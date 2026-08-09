const state = { annotations: [], anchor: null, kind: "comment", showAll: false, token: "", ranges: new Map() }
const elements = Object.fromEntries([
  "annotation-body", "annotation-list", "body-label", "composer", "composer-error", "composer-title",
  "document", "document-path", "empty-state", "open-count", "replacement", "replacement-field",
  "selected-quote", "selection-toolbar", "title", "toggle-filter",
].map((id) => [id.replaceAll("-", "_"), document.querySelector(`#${id}`)]))
const labels = {
  comment: "批注", replace: "建议替换", delete: "建议删除", open: "待处理", pending: "待处理",
  accepted: "已采纳", resolved: "已解决", rejected: "已拒绝",
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(state.token ? { "X-Review-Token": state.token } : {}), ...options.headers },
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || "请求失败")
  return value
}

function isActive(annotation) { return annotation.status === "open" || annotation.status === "pending" }
function escapeHtml(value) { const node = document.createElement("span"); node.textContent = value || ""; return node.innerHTML }

function textNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes = []
  let offset = 0
  while (walker.nextNode()) {
    const node = walker.currentNode
    const start = offset
    offset += node.nodeValue.length
    nodes.push({ node, start, end: offset })
  }
  return { nodes, text: nodes.map((entry) => entry.node.nodeValue).join("") }
}

function rangeAt(nodes, start, end) {
  const first = nodes.find((entry) => entry.start <= start && entry.end >= start)
  const last = nodes.find((entry) => entry.start < end && entry.end >= end)
  if (!first || !last) return null
  const range = new Range()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}

function locateAnchor(anchor) {
  const quote = anchor.textQuote
  const { nodes, text } = textNodes(elements.document)
  let searchFrom = 0
  let best = null
  while (searchFrom <= text.length) {
    const start = text.indexOf(quote.exact, searchFrom)
    if (start < 0) break
    const before = text.slice(Math.max(0, start - quote.prefix.length), start)
    const after = text.slice(start + quote.exact.length, start + quote.exact.length + quote.suffix.length)
    const score = Number(Boolean(quote.prefix) && before === quote.prefix) + Number(Boolean(quote.suffix) && after === quote.suffix)
    if (!best || score > best.score) best = { start, end: start + quote.exact.length, score }
    if (score === 2) break
    searchFrom = start + Math.max(1, quote.exact.length)
  }
  return best ? rangeAt(nodes, best.start, best.end) : null
}

function paintHighlights() {
  state.ranges.clear()
  const comments = []
  const suggestions = []
  for (const annotation of state.annotations.filter(isActive)) {
    const range = locateAnchor(annotation.anchor)
    if (!range) continue
    state.ranges.set(annotation.id, range)
    if (annotation.kind === "comment") comments.push(range)
    else suggestions.push(range)
  }
  if (globalThis.CSS?.highlights) {
    CSS.highlights.clear()
    if (comments.length) CSS.highlights.set("review-comment", new Highlight(...comments))
    if (suggestions.length) CSS.highlights.set("review-suggestion", new Highlight(...suggestions))
  }
}

function annotationCard(annotation) {
  const active = isActive(annotation)
  const nextStatus = annotation.kind === "comment" ? (active ? "resolved" : "open") : (active ? "rejected" : "pending")
  const actionLabel = annotation.kind === "comment" ? (active ? "标记已解决" : "重新打开") : (active ? "拒绝建议" : "重新打开")
  const action = annotation.status === "accepted" ? "" : `<button class="text-button update-status" data-status="${nextStatus}" type="button">${actionLabel}</button>`
  const replacement = annotation.kind === "replace" ? `<div class="replacement"><span>替换为</span><p>${escapeHtml(annotation.replacement)}</p></div>` : ""
  const body = annotation.body ? `<p class="annotation-body">${escapeHtml(annotation.body)}</p>` : ""
  const stale = !state.ranges.has(annotation.id) && active ? `<span class="stale">未定位</span>` : ""
  return `<article class="annotation-card ${active ? "active" : "closed"}" data-id="${annotation.id}">
    <div class="annotation-meta"><span class="kind">${labels[annotation.kind]}</span><span class="status">${labels[annotation.status]}</span>${stale}</div>
    <blockquote>${escapeHtml(annotation.anchor.textQuote.exact)}</blockquote>${replacement}${body}
    <div class="annotation-actions"><button class="text-button locate" type="button">定位</button>${action}</div></article>`
}

function renderAnnotations() {
  paintHighlights()
  const visible = state.showAll ? state.annotations : state.annotations.filter(isActive)
  elements.annotation_list.innerHTML = visible.map(annotationCard).join("")
  elements.empty_state.hidden = visible.length > 0
  elements.open_count.textContent = String(state.annotations.filter(isActive).length)
  elements.toggle_filter.textContent = state.showAll ? "仅看待处理" : "显示全部"
  for (const card of elements.annotation_list.querySelectorAll(".annotation-card")) {
    const id = card.dataset.id
    card.querySelector(".locate").addEventListener("click", () => {
      const range = state.ranges.get(id) || locateAnchor(state.annotations.find((item) => item.id === id).anchor)
      range?.startContainer.parentElement?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
    card.querySelector(".update-status")?.addEventListener("click", async (event) => {
      try {
        const updated = await api(`/api/annotations/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ status: event.currentTarget.dataset.status }) })
        state.annotations = state.annotations.map((item) => item.id === id ? updated : item)
        renderAnnotations()
      } catch (error) { alert(error.message) }
    })
  }
}

function selectedAnchor() {
  const selection = getSelection()
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE ? range.commonAncestorContainer.parentElement : range.commonAncestorContainer
  if (!elements.document.contains(container)) return null
  const exact = range.toString()
  if (!exact.trim()) return null
  const beforeRange = new Range()
  beforeRange.selectNodeContents(elements.document)
  beforeRange.setEnd(range.startContainer, range.startOffset)
  const fullText = elements.document.textContent
  const start = beforeRange.toString().length
  return { textQuote: { exact, prefix: fullText.slice(Math.max(0, start - 64), start), suffix: fullText.slice(start + exact.length, start + exact.length + 64) } }
}

function showSelectionToolbar(range) {
  const box = range.getBoundingClientRect()
  elements.selection_toolbar.hidden = false
  elements.selection_toolbar.style.left = `${Math.min(window.innerWidth - elements.selection_toolbar.offsetWidth - 12, Math.max(12, box.left + box.width / 2 - elements.selection_toolbar.offsetWidth / 2))}px`
  elements.selection_toolbar.style.top = `${Math.max(12, box.top - 48)}px`
}

function openComposer(kind) {
  state.kind = kind
  elements.composer.hidden = false
  elements.composer_title.textContent = labels[kind]
  elements.selected_quote.textContent = state.anchor.textQuote.exact
  elements.replacement_field.hidden = kind !== "replace"
  elements.body_label.textContent = kind === "comment" ? "批注" : "说明（可选）"
  elements.annotation_body.value = ""
  elements.replacement.value = ""
  elements.composer_error.textContent = ""
  elements.selection_toolbar.hidden = true
  elements.annotation_body.focus()
}

function closeComposer() {
  elements.composer.hidden = true
  state.anchor = null
  getSelection()?.removeAllRanges()
}

elements.document.addEventListener("mouseup", () => setTimeout(() => {
  const anchor = selectedAnchor()
  if (!anchor) return void (elements.selection_toolbar.hidden = true)
  state.anchor = anchor
  showSelectionToolbar(getSelection().getRangeAt(0))
}))
for (const button of elements.selection_toolbar.querySelectorAll("button")) {
  button.addEventListener("mousedown", (event) => event.preventDefault())
  button.addEventListener("click", () => openComposer(button.dataset.kind))
}
document.querySelector("#save-annotation").addEventListener("click", async () => {
  try {
    const annotation = await api("/api/annotations", { method: "POST", body: JSON.stringify({ kind: state.kind, anchor: state.anchor, body: elements.annotation_body.value, replacement: elements.replacement.value }) })
    state.annotations.push(annotation)
    closeComposer()
    renderAnnotations()
  } catch (error) { elements.composer_error.textContent = error.message }
})
document.querySelector("#close-composer").addEventListener("click", closeComposer)
document.querySelector("#cancel-composer").addEventListener("click", closeComposer)
elements.toggle_filter.addEventListener("click", () => { state.showAll = !state.showAll; renderAnnotations() })
window.addEventListener("scroll", () => { elements.selection_toolbar.hidden = true }, { passive: true })
window.addEventListener("resize", () => { elements.selection_toolbar.hidden = true })

async function start() {
  try {
    const review = await api("/api/document")
    state.token = review.writeToken
    state.annotations = review.annotations
    elements.title.textContent = review.title
    elements.document_path.textContent = review.documentPath
    elements.document.innerHTML = review.html
    document.title = `${review.title} · 文档审阅`
    renderAnnotations()
  } catch (error) { elements.document.innerHTML = `<p class="load-error">${escapeHtml(error.message)}</p>` }
}

start()
