import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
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

  const stopped = JSON.parse(await hooks.tool.document_review_stop.execute({
    path: documentPath,
  }, context))
  assert.equal(stopped.stopped, true)
})
