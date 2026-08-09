import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import DocumentReviewPlugin from "../src/plugin.js"
import {
  addAnnotation,
  createReviewServer,
  listAnnotations,
  resolveDocumentPath,
  updateAnnotationStatus,
} from "../src/review.js"

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "opencode-document-review-"))
  const documentPath = join(directory, "设计稿.md")
  const source = "# 设计稿\n\n这是一段需要审阅的文字。\n"
  await writeFile(documentPath, source, "utf8")
  return { directory, documentPath, source }
}

async function requestWithHost(url, host) {
  return new Promise((resolveRequest, reject) => {
    const request = httpRequest(url, { headers: { Host: host } }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolveRequest({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }))
    })
    request.on("error", reject)
    request.end()
  })
}

function commentInput(index) {
  return {
    kind: "comment",
    anchor: { textQuote: { exact: "需要审阅", prefix: "", suffix: "" } },
    body: `批注 ${index}`,
  }
}

test("stores review annotations beside an absolute Markdown path without changing source", async () => {
  const { documentPath, source } = await fixture()
  const canonicalPath = await resolveDocumentPath(documentPath, process.cwd())

  const created = await addAnnotation(canonicalPath, {
    kind: "replace",
    anchor: {
      textQuote: {
        exact: "需要审阅",
        prefix: "这是一段",
        suffix: "的文字。",
      },
    },
    body: "表达更直接",
    replacement: "应当审阅",
  })

  assert.equal(created.status, "pending")
  assert.equal(await readFile(documentPath, "utf8"), source)

  const listed = await listAnnotations(canonicalPath)
  assert.equal(listed.annotations.length, 1)
  assert.equal(listed.annotations[0].id, created.id)
  assert.equal(listed.stale, false)

  const updated = await updateAnnotationStatus(canonicalPath, created.id, "accepted")
  assert.equal(updated.status, "accepted")
  assert.equal(await readFile(documentPath, "utf8"), source)
})

test("serves the review UI with token-protected writes", async () => {
  const { documentPath } = await fixture()
  const session = await createReviewServer(documentPath, { port: 0, openBrowser: false })

  try {
    const documentResponse = await fetch(`${session.url}/api/document`)
    assert.equal(documentResponse.status, 200)
    const document = await documentResponse.json()
    assert.match(document.html, /需要审阅/)

    const rebound = await requestWithHost(`${session.url}/api/document`, "attacker.example")
    assert.equal(rebound.status, 421)
    assert.doesNotMatch(rebound.body, /writeToken/)

    const foreignOrigin = await fetch(`${session.url}/api/document`, {
      headers: { Origin: "https://attacker.example" },
    })
    assert.equal(foreignOrigin.status, 403)
    assert.doesNotMatch(await foreignOrigin.text(), /writeToken/)

    const denied = await fetch(`${session.url}/api/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "comment",
        anchor: { textQuote: { exact: "需要审阅", prefix: "", suffix: "" } },
        body: "批注",
      }),
    })
    assert.equal(denied.status, 403)

    const created = await fetch(`${session.url}/api/annotations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Review-Token": document.writeToken,
      },
      body: JSON.stringify({
        kind: "comment",
        anchor: { textQuote: { exact: "需要审阅", prefix: "", suffix: "" } },
        body: "批注",
      }),
    })
    assert.equal(created.status, 201)
  } finally {
    await session.close()
  }
})

test("exposes start, list, update, and stop OpenCode tools", async () => {
  const { documentPath } = await fixture()
  const hooks = await DocumentReviewPlugin({})
  const context = {
    directory: process.cwd(),
    worktree: process.cwd(),
    metadata() {},
  }

  const started = JSON.parse(await hooks.tool.document_review_start.execute({
    path: documentPath,
    openBrowser: false,
  }, context))
  assert.equal(started.documentPath, documentPath)

  const listed = JSON.parse(await hooks.tool.document_review_list.execute({
    path: documentPath,
    includeClosed: false,
  }, context))
  assert.deepEqual(listed.annotations, [])

  const created = await addAnnotation(documentPath, commentInput(1))
  const updated = JSON.parse(await hooks.tool.document_review_update.execute({
    path: documentPath,
    annotationId: created.id,
    status: "resolved",
  }, context))
  assert.equal(updated.status, "resolved")

  const stopped = JSON.parse(await hooks.tool.document_review_stop.execute({
    path: documentPath,
  }, context))
  assert.equal(stopped.stopped, true)
})

test("coalesces concurrent starts and closes sessions when the OpenCode instance is disposed", async () => {
  const { documentPath } = await fixture()
  const hooks = await DocumentReviewPlugin({})
  const context = { directory: process.cwd(), metadata() {} }

  const [first, second] = await Promise.all([
    hooks.tool.document_review_start.execute({ path: documentPath, openBrowser: false }, context),
    hooks.tool.document_review_start.execute({ path: documentPath, openBrowser: false }, context),
  ]).then((values) => values.map(JSON.parse))

  assert.equal(first.url, second.url)
  assert.equal([first.reused, second.reused].filter(Boolean).length, 1)

  await hooks.event({ event: { type: "server.instance.disposed", properties: { directory: process.cwd() } } })
  await assert.rejects(fetch(first.url))
})

test("preserves annotations written concurrently by independent plugin module instances", async () => {
  const { documentPath } = await fixture()
  const firstModule = await import(`../src/review.js?writer=first-${Date.now()}`)
  const secondModule = await import(`../src/review.js?writer=second-${Date.now()}`)

  await Promise.all(Array.from({ length: 24 }, (_, index) => {
    const writer = index % 2 === 0 ? firstModule : secondModule
    return writer.addAnnotation(documentPath, commentInput(index))
  }))

  const listed = await listAnnotations(documentPath)
  assert.equal(listed.annotations.length, 24)
  assert.equal(new Set(listed.annotations.map((item) => item.body)).size, 24)
})

test("ignores and repairs an incomplete append-only tail", async () => {
  const { documentPath } = await fixture()
  const created = await addAnnotation(documentPath, commentInput(1))
  const listed = await listAnnotations(documentPath)
  await appendFile(listed.sidecarPath, '{"schema":"local-review/v1","id":"partial', "utf8")

  const readable = await listAnnotations(documentPath)
  assert.deepEqual(readable.annotations.map((item) => item.id), [created.id])

  await addAnnotation(documentPath, commentInput(2))
  const repaired = await readFile(listed.sidecarPath, "utf8")
  assert.equal(repaired.endsWith("\n"), true)
  assert.doesNotMatch(repaired, /"id":"partial/)
  assert.equal((await listAnnotations(documentPath)).annotations.length, 2)
})

test("does not leak sessions when dispose or stop races with start", async () => {
  const disposedFixture = await fixture()
  const disposedHooks = await DocumentReviewPlugin({})
  const context = { directory: process.cwd(), metadata() {} }
  const pendingDisposedStart = disposedHooks.tool.document_review_start.execute({
    path: disposedFixture.documentPath,
    openBrowser: false,
  }, context)
  await disposedHooks.event({ event: { type: "server.instance.disposed", properties: {} } })
  await assert.rejects(pendingDisposedStart, /disposed/)
  await assert.rejects(
    disposedHooks.tool.document_review_start.execute({
      path: disposedFixture.documentPath,
      openBrowser: false,
    }, context),
    /disposed/,
  )

  const stoppedFixture = await fixture()
  const stoppedHooks = await DocumentReviewPlugin({})
  const pendingStoppedStart = stoppedHooks.tool.document_review_start.execute({
    path: stoppedFixture.documentPath,
    openBrowser: false,
  }, context)
  const pendingStop = stoppedHooks.tool.document_review_stop.execute({
    path: stoppedFixture.documentPath,
  }, context)
  const [startOutcome, stopOutcome] = await Promise.allSettled([pendingStoppedStart, pendingStop])
  assert.equal(stopOutcome.status, "fulfilled")
  const stopped = JSON.parse(stopOutcome.value)
  if (startOutcome.status === "fulfilled") {
    assert.equal(stopped.stopped, true)
    await assert.rejects(fetch(JSON.parse(startOutcome.value).url))
  } else {
    assert.match(startOutcome.reason.message, /cancelled by a concurrent stop/)
    assert.equal(stopped.stopped, false)
  }

  const stopFirstFixture = await fixture()
  const stopFirstHooks = await DocumentReviewPlugin({})
  const stopFirst = stopFirstHooks.tool.document_review_stop.execute({
    path: stopFirstFixture.documentPath,
  }, context)
  const startSecond = stopFirstHooks.tool.document_review_start.execute({
    path: stopFirstFixture.documentPath,
    openBrowser: false,
  }, context)
  const stopFirstResult = JSON.parse(await stopFirst)
  assert.equal(stopFirstResult.stopped, false)
  await assert.rejects(startSecond, /cancelled by a concurrent stop/)
})
