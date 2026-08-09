import { tool } from "@opencode-ai/plugin"

import {
  createReviewServer,
  listAnnotations,
  resolveDocumentPath,
  updateAnnotationStatus,
} from "./review.js"

const sessions = new Map()

function result(value) {
  return JSON.stringify(value, null, 2)
}

function sessionKey(documentPath) {
  return process.platform === "win32" ? documentPath.toLowerCase() : documentPath
}

export default async function DocumentReviewPlugin() {
  return {
    tool: {
      document_review_start: tool({
        description: "Open a local browser review page for an explicit Markdown file. The source stays read-only; annotations are written beside it as .review.jsonl.",
        args: {
          path: tool.schema.string().describe("Absolute Markdown path, or a path relative to the current OpenCode directory"),
          openBrowser: tool.schema.boolean().optional().default(true).describe("Open the system browser after starting the local server"),
        },
        async execute(args, context) {
          const documentPath = await resolveDocumentPath(args.path, context.directory)
          const key = sessionKey(documentPath)
          const existing = sessions.get(key)
          if (existing) {
            context.metadata?.({ title: `Reviewing ${documentPath}` })
            return result({ reused: true, documentPath, sidecarPath: existing.sidecarPath, url: existing.url })
          }
          const session = await createReviewServer(documentPath, { openBrowser: args.openBrowser })
          sessions.set(key, session)
          context.metadata?.({ title: `Reviewing ${documentPath}` })
          return result({ reused: false, documentPath, sidecarPath: session.sidecarPath, url: session.url })
        },
      }),

      document_review_list: tool({
        description: "Read structured review annotations for a Markdown file, including source-hash staleness. Closed records are omitted by default.",
        args: {
          path: tool.schema.string().describe("Absolute Markdown path, or a path relative to the current OpenCode directory"),
          includeClosed: tool.schema.boolean().optional().default(false).describe("Include resolved, accepted, and rejected annotations"),
        },
        async execute(args, context) {
          const documentPath = await resolveDocumentPath(args.path, context.directory)
          const review = await listAnnotations(documentPath)
          const annotations = args.includeClosed
            ? review.annotations
            : review.annotations.filter((item) => item.status === "open" || item.status === "pending")
          context.metadata?.({ title: `Review notes for ${documentPath}` })
          return result({ ...review, annotations })
        },
      }),

      document_review_update: tool({
        description: "Update one review annotation after OpenCode has handled it. Comments use resolved/open; suggestions use accepted/rejected/pending.",
        args: {
          path: tool.schema.string().describe("Absolute Markdown path, or a path relative to the current OpenCode directory"),
          annotationId: tool.schema.string().min(1),
          status: tool.schema.enum(["open", "resolved", "pending", "accepted", "rejected"]),
        },
        async execute(args, context) {
          const documentPath = await resolveDocumentPath(args.path, context.directory)
          const annotation = await updateAnnotationStatus(documentPath, args.annotationId, args.status)
          context.metadata?.({ title: `Updated review note ${args.annotationId}` })
          return result(annotation)
        },
      }),

      document_review_stop: tool({
        description: "Stop the local browser review session for a Markdown file. Review annotations remain on disk.",
        args: {
          path: tool.schema.string().describe("Absolute Markdown path, or a path relative to the current OpenCode directory"),
        },
        async execute(args, context) {
          const documentPath = await resolveDocumentPath(args.path, context.directory)
          const key = sessionKey(documentPath)
          const session = sessions.get(key)
          if (!session) return result({ stopped: false, documentPath, reason: "No active review session" })
          await session.close()
          sessions.delete(key)
          context.metadata?.({ title: `Stopped review for ${documentPath}` })
          return result({ stopped: true, documentPath })
        },
      }),
    },
  }
}
