import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { access, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import { extname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

import MarkdownIt from "markdown-it"

const markdown = new MarkdownIt({ html: false, linkify: true, typographer: false })
const publicDirectory = fileURLToPath(new URL("../public/", import.meta.url))
const writeQueues = new Map()
const activeStatuses = new Set(["open", "pending"])
const allowedStatuses = {
  comment: new Set(["open", "resolved"]),
  replace: new Set(["pending", "accepted", "rejected"]),
  delete: new Set(["pending", "accepted", "rejected"]),
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  response.end(JSON.stringify(value))
}

function securityHeaders(response) {
  response.setHeader("Cache-Control", "no-store")
  response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  response.setHeader("Referrer-Policy", "no-referrer")
  response.setHeader("X-Content-Type-Options", "nosniff")
  response.setHeader("X-Frame-Options", "DENY")
}

function hashDocument(source) {
  return `sha256:${createHash("sha256").update(source).digest("hex")}`
}

function sidecarPath(documentPath) {
  return `${documentPath}.review.jsonl`
}

function titleFromMarkdown(source, documentPath) {
  return source.match(/^#\s+(.+)$/m)?.[1]?.trim() || documentPath.split(/[\\/]/).at(-1)
}

function normalizeAnchor(anchor) {
  const quote = anchor?.textQuote
  if (!quote || typeof quote.exact !== "string" || !quote.exact.trim()) {
    throw new Error("A non-empty textQuote.exact anchor is required")
  }
  return {
    textQuote: {
      exact: quote.exact,
      prefix: typeof quote.prefix === "string" ? quote.prefix : "",
      suffix: typeof quote.suffix === "string" ? quote.suffix : "",
    },
  }
}

function normalizeAnnotationInput(input) {
  if (!allowedStatuses[input?.kind]) throw new Error("kind must be comment, replace, or delete")
  const body = typeof input.body === "string" ? input.body.trim() : ""
  const replacement = typeof input.replacement === "string" ? input.replacement : ""
  if (input.kind === "comment" && !body) throw new Error("A comment body is required")
  if (input.kind === "replace" && !replacement) throw new Error("Replacement text is required")
  return { kind: input.kind, anchor: normalizeAnchor(input.anchor), body, replacement }
}

async function readJsonl(path) {
  try {
    const source = await readFile(path, "utf8")
    if (!source.trim()) return []
    return source.split(/\r?\n/).filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line)
      } catch {
        throw new Error(`Invalid JSONL record at line ${index + 1}: ${path}`)
      }
    })
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

async function saveJsonl(path, annotations) {
  const serialized = annotations.length ? `${annotations.map((item) => JSON.stringify(item)).join("\n")}\n` : ""
  const temporaryPath = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(temporaryPath, serialized, "utf8")
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporaryPath, path)
        return
      } catch (error) {
        if (!["EACCES", "EBUSY", "EPERM"].includes(error.code) || attempt >= 6) throw error
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (2 ** attempt)))
      }
    }
  } catch (error) {
    if (!["EACCES", "EBUSY", "EPERM"].includes(error.code)) throw error
    await writeFile(path, serialized, "utf8")
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

async function mutateSidecar(path, mutation) {
  const previous = writeQueues.get(path) || Promise.resolve()
  const operation = previous.catch(() => {}).then(async () => {
    const annotations = await readJsonl(path)
    const result = await mutation(annotations)
    await saveJsonl(path, annotations)
    return result
  })
  writeQueues.set(path, operation)
  try {
    return await operation
  } finally {
    if (writeQueues.get(path) === operation) writeQueues.delete(path)
  }
}

async function readRequestBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error("Request body exceeds 1 MiB")
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

function openInBrowser(url) {
  const command = process.platform === "win32"
    ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : ["xdg-open", [url]]
  const child = spawn(command[0], command[1], { detached: true, stdio: "ignore", windowsHide: true })
  child.on("error", () => {})
  child.unref()
}

export async function resolveDocumentPath(inputPath, baseDirectory) {
  if (typeof inputPath !== "string" || !inputPath.trim()) throw new Error("A Markdown path is required")
  const absolutePath = isAbsolute(inputPath) ? resolve(inputPath) : resolve(baseDirectory, inputPath)
  if (![".md", ".markdown"].includes(extname(absolutePath).toLowerCase())) {
    throw new Error("Only .md and .markdown documents can be reviewed")
  }
  await access(absolutePath, constants.R_OK)
  const info = await stat(absolutePath)
  if (!info.isFile()) throw new Error("Review path must point to a file")
  return realpath(absolutePath)
}

export async function listAnnotations(documentPath) {
  const source = await readFile(documentPath, "utf8")
  const documentHash = hashDocument(source)
  const annotations = await readJsonl(sidecarPath(documentPath))
  return {
    documentPath,
    sidecarPath: sidecarPath(documentPath),
    documentHash,
    stale: annotations.some((item) => activeStatuses.has(item.status) && item.documentHash !== documentHash),
    annotations,
  }
}

export async function addAnnotation(documentPath, input) {
  const normalized = normalizeAnnotationInput(input)
  const source = await readFile(documentPath, "utf8")
  const now = new Date().toISOString()
  const annotation = {
    schema: "local-review/v1",
    id: randomUUID(),
    document: documentPath,
    documentHash: hashDocument(source),
    kind: normalized.kind,
    status: normalized.kind === "comment" ? "open" : "pending",
    anchor: normalized.anchor,
    body: normalized.body,
    replacement: normalized.replacement,
    author: "browser",
    createdAt: now,
    updatedAt: now,
  }
  return mutateSidecar(sidecarPath(documentPath), (annotations) => {
    annotations.push(annotation)
    return annotation
  })
}

export async function updateAnnotationStatus(documentPath, annotationId, status) {
  return mutateSidecar(sidecarPath(documentPath), (annotations) => {
    const annotation = annotations.find((item) => item.id === annotationId)
    if (!annotation) throw new Error(`Annotation not found: ${annotationId}`)
    if (!allowedStatuses[annotation.kind]?.has(status)) {
      throw new Error(`Status ${status} is not valid for ${annotation.kind}`)
    }
    annotation.status = status
    annotation.updatedAt = new Date().toISOString()
    return annotation
  })
}

export async function createReviewServer(inputPath, options = {}) {
  const documentPath = await resolveDocumentPath(inputPath, options.baseDirectory || process.cwd())
  const writeToken = randomBytes(24).toString("base64url")

  const server = createServer(async (request, response) => {
    securityHeaders(response)
    try {
      const url = new URL(request.url, "http://127.0.0.1")
      if (request.method === "GET" && url.pathname === "/api/health") {
        return json(response, 200, { ok: true, documentPath })
      }
      if (request.method === "GET" && url.pathname === "/api/document") {
        const source = await readFile(documentPath, "utf8")
        const review = await listAnnotations(documentPath)
        return json(response, 200, {
          ...review,
          title: titleFromMarkdown(source, documentPath),
          html: markdown.render(source),
          writeToken,
        })
      }
      if (request.method === "POST" && url.pathname === "/api/annotations") {
        if (request.headers["x-review-token"] !== writeToken) return json(response, 403, { error: "Invalid review token" })
        const annotation = await addAnnotation(documentPath, await readRequestBody(request))
        return json(response, 201, annotation)
      }
      const annotationMatch = url.pathname.match(/^\/api\/annotations\/([^/]+)$/)
      if (request.method === "PATCH" && annotationMatch) {
        if (request.headers["x-review-token"] !== writeToken) return json(response, 403, { error: "Invalid review token" })
        const body = await readRequestBody(request)
        const annotation = await updateAnnotationStatus(documentPath, decodeURIComponent(annotationMatch[1]), body.status)
        return json(response, 200, annotation)
      }
      if (request.method === "GET" && ["/", "/index.html", "/app.js", "/styles.css"].includes(url.pathname)) {
        const fileName = url.pathname === "/" ? "index.html" : url.pathname.slice(1)
        const contentType = fileName.endsWith(".css") ? "text/css; charset=utf-8" : fileName.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8"
        response.writeHead(200, { "Content-Type": contentType })
        return response.end(await readFile(resolve(publicDirectory, fileName)))
      }
      json(response, 404, { error: "Not found" })
    } catch (error) {
      json(response, 400, { error: error.message })
    }
  })

  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(options.port ?? 0, "127.0.0.1", resolveListen)
  })
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}`
  if (options.openBrowser !== false) openInBrowser(url)

  return {
    documentPath,
    sidecarPath: sidecarPath(documentPath),
    url,
    async close() {
      if (!server.listening) return
      await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
    },
  }
}
