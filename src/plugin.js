import { tool } from "@opencode-ai/plugin"

import {
  createReviewServer,
  listAnnotations,
  resolveDocumentPath,
  updateAnnotationStatus,
} from "./review.js"

function result(value) {
  return JSON.stringify(value, null, 2)
}

export default async function DocumentReviewPlugin() {
  const sessions = new Map()
  const pendingStarts = new Set()
  const stopBarriers = new Set()
  let disposed = false

  async function isStopRequested(documentPath) {
    const paths = await Promise.all([...stopBarriers].map(async (barrier) => {
      try {
        return await barrier.documentPathPromise
      } catch {
        return null
      }
    }))
    return paths.includes(documentPath)
  }

  async function closeAllSessions() {
    const pending = [...sessions.values()]
    sessions.clear()
    await Promise.allSettled(pending.map(async (sessionPromise) => {
      const session = await sessionPromise
      await session.close()
    }))
  }

  return {
    event: async ({ event }) => {
      if (event.type === "server.instance.disposed") {
        disposed = true
        await Promise.allSettled([...pendingStarts])
        await closeAllSessions()
      }
    },
    tool: {
      document_review_start: tool({
        description: "Open a local browser review page for an explicit Markdown file. The source stays read-only; annotations are written beside it as .review.jsonl.",
        args: {
          path: tool.schema.string().describe("Absolute Markdown path, or a path relative to the current OpenCode directory"),
          openBrowser: tool.schema.boolean().optional().default(true).describe("Open the system browser after starting the local server"),
        },
        async execute(args, context) {
          if (disposed) throw new Error("Document review plugin instance is disposed")
          const operation = (async () => {
            const documentPath = await resolveDocumentPath(args.path, context.directory)
            if (disposed) throw new Error("Document review plugin instance is disposed")
            if (await isStopRequested(documentPath)) throw new Error("Document review session start was cancelled by a concurrent stop")
            let sessionPromise = sessions.get(documentPath)
            const reused = Boolean(sessionPromise)
            if (!sessionPromise) {
              sessionPromise = createReviewServer(documentPath, { openBrowser: args.openBrowser })
              sessions.set(documentPath, sessionPromise)
            }
            let session
            try {
              session = await sessionPromise
            } catch (error) {
              if (sessions.get(documentPath) === sessionPromise) sessions.delete(documentPath)
              throw error
            }
            if (disposed || await isStopRequested(documentPath)) {
              if (sessions.get(documentPath) === sessionPromise) sessions.delete(documentPath)
              await session.close()
              if (disposed) throw new Error("Document review plugin instance is disposed")
              throw new Error("Document review session start was cancelled by a concurrent stop")
            }
            context.metadata?.({ title: `Reviewing ${documentPath}` })
            return result({ reused, documentPath, sidecarPath: session.sidecarPath, url: session.url })
          })()
          pendingStarts.add(operation)
          try {
            return await operation
          } finally {
            pendingStarts.delete(operation)
          }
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
          const barrier = { documentPathPromise: resolveDocumentPath(args.path, context.directory) }
          stopBarriers.add(barrier)
          try {
            const documentPath = await barrier.documentPathPromise
            await Promise.allSettled([...pendingStarts])
            const sessionPromise = sessions.get(documentPath)
            if (!sessionPromise) return result({ stopped: false, documentPath, reason: "No active review session" })
            sessions.delete(documentPath)
            const session = await sessionPromise
            await session.close()
            context.metadata?.({ title: `Stopped review for ${documentPath}` })
            return result({ stopped: true, documentPath })
          } finally {
            stopBarriers.delete(barrier)
          }
        },
      }),
    },
  }
}
