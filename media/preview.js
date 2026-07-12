// @ts-check
(function () {
  const vscode = acquireVsCodeApi();

  const content = document.getElementById('content');
  const commentList = document.getElementById('comment-list');
  const commentCount = document.getElementById('comment-count');
  const submitBtn = document.getElementById('submit-btn');
  const addBtn = document.getElementById('add-comment-btn');
  const popup = document.getElementById('comment-popup');
  const popupQuote = document.getElementById('popup-quote');
  const popupText = /** @type {HTMLTextAreaElement} */ (document.getElementById('popup-text'));
  const popupSave = document.getElementById('popup-save');
  const popupCancel = document.getElementById('popup-cancel');

  let comments = [];
  let pending = null; // { line, quote } captured when "Add comment" is clicked

  // ---------- rendering ----------

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'render') {
      const scrollY = window.scrollY;
      content.innerHTML = msg.html;
      comments = msg.comments || [];
      applyHighlights();
      renderSidebar();
      window.scrollTo(0, scrollY);
    }
  });

  function renderSidebar() {
    const open = comments.filter((c) => !c.resolved).length;
    commentCount.textContent = comments.length
      ? open + ' open / ' + comments.length + ' total'
      : 'No comments yet — select text to comment';
    submitBtn.disabled = open === 0;
    submitBtn.textContent = open ? 'Submit ' + open + ' to Copilot' : 'Submit to Copilot';

    commentList.innerHTML = '';
    const sorted = comments.slice().sort((a, b) => a.line - b.line);
    for (const c of sorted) {
      const card = document.createElement('div');
      card.className = 'comment-card' + (c.resolved ? ' resolved' : '');

      const quote = document.createElement('div');
      quote.className = 'card-quote';
      quote.textContent = c.quote || '(whole block)';
      card.appendChild(quote);

      const text = document.createElement('div');
      text.className = 'card-text';
      text.textContent = c.text;
      card.appendChild(text);

      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const lineBtn = document.createElement('button');
      lineBtn.textContent = 'L' + (c.line + 1);
      lineBtn.title = 'Go to source line';
      lineBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'goToSource', line: c.line });
      });
      actions.appendChild(lineBtn);

      const resolveBtn = document.createElement('button');
      resolveBtn.textContent = c.resolved ? 'Reopen' : 'Resolve';
      resolveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'toggleResolved', id: c.id });
      });
      actions.appendChild(resolveBtn);

      const delBtn = document.createElement('button');
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'deleteComment', id: c.id });
      });
      actions.appendChild(delBtn);

      card.appendChild(actions);

      card.addEventListener('click', () => {
        const mark = content.querySelector('[data-comment-id="' + c.id + '"]');
        const target = mark || findBlockForLine(c.line);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('flash');
          setTimeout(() => target.classList.remove('flash'), 1200);
        }
      });

      commentList.appendChild(card);
    }
  }

  // ---------- highlighting ----------

  function findBlockForLine(line) {
    let best = null;
    let bestLine = -1;
    for (const el of content.querySelectorAll('[data-line]')) {
      const l = parseInt(el.getAttribute('data-line') || '', 10);
      if (!isNaN(l) && l <= line && l > bestLine) {
        bestLine = l;
        best = el;
      }
    }
    return best;
  }

  function applyHighlights() {
    const reanchored = [];
    for (const c of comments) {
      if (!c.quote) {
        continue;
      }
      const block = findBlockForLine(c.line);
      // Prefer searching the anchored block; fall back to the whole document
      // in case the source shifted since the comment was made.
      const mark = (block && highlightIn(block, c)) || highlightIn(content, c);
      if (!mark) {
        continue;
      }
      // The document may have been edited (e.g. by Copilot) since this
      // comment was made. Wherever the quote actually landed is the truth:
      // update the comment's line so go-to-source and prompts stay accurate.
      const landed = mark.closest('[data-line]');
      const newLine = landed ? parseInt(landed.getAttribute('data-line') || '', 10) : NaN;
      if (!isNaN(newLine) && newLine !== c.line) {
        c.line = newLine;
        reanchored.push({ id: c.id, line: newLine });
      }
    }
    if (reanchored.length) {
      vscode.postMessage({ type: 'reanchor', updates: reanchored });
    }
  }

  function highlightIn(root, comment) {
    const range = findTextRange(root, comment.quote);
    if (!range) {
      return null;
    }
    const mark = document.createElement('mark');
    mark.className = 'mr-highlight' + (comment.resolved ? ' resolved' : '');
    mark.setAttribute('data-comment-id', comment.id);
    try {
      mark.appendChild(range.extractContents());
      range.insertNode(mark);
      return mark;
    } catch {
      return null;
    }
  }

  /** Find `needle` in the concatenated text of `root` and return a DOM Range. */
  function findTextRange(root, needle) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let full = '';
    let n;
    while ((n = walker.nextNode())) {
      // Skip text inside existing highlight marks to avoid nesting.
      if (n.parentElement && n.parentElement.closest('mark.mr-highlight')) {
        full += n.nodeValue;
        nodes.push({ node: null, start: full.length - n.nodeValue.length, end: full.length });
        continue;
      }
      nodes.push({ node: n, start: full.length, end: full.length + n.nodeValue.length });
      full += n.nodeValue;
    }
    const idx = full.indexOf(needle);
    if (idx === -1) {
      return null;
    }
    const endIdx = idx + needle.length;
    let startNode = null, startOffset = 0, endNode = null, endOffset = 0;
    for (const rec of nodes) {
      if (!rec.node) {
        continue;
      }
      if (startNode === null && idx >= rec.start && idx < rec.end) {
        startNode = rec.node;
        startOffset = idx - rec.start;
      }
      if (endIdx > rec.start && endIdx <= rec.end) {
        endNode = rec.node;
        endOffset = endIdx - rec.start;
      }
    }
    if (!startNode || !endNode) {
      return null;
    }
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  }

  // ---------- selection -> add comment ----------

  document.addEventListener('mouseup', (e) => {
    if (popup.contains(e.target) || addBtn.contains(e.target)) {
      return;
    }
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        addBtn.hidden = true;
        return;
      }
      const range = sel.getRangeAt(0);
      if (!content.contains(range.commonAncestorContainer)) {
        addBtn.hidden = true;
        return;
      }
      const rect = range.getBoundingClientRect();
      addBtn.style.top = window.scrollY + rect.bottom + 6 + 'px';
      addBtn.style.left = window.scrollX + Math.max(8, rect.left) + 'px';
      addBtn.hidden = false;
    }, 0);
  });

  addBtn.addEventListener('click', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      addBtn.hidden = true;
      return;
    }
    const range = sel.getRangeAt(0);
    let el = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;
    const lineEl = el && el.closest ? el.closest('[data-line]') : null;
    const line = lineEl ? parseInt(lineEl.getAttribute('data-line') || '0', 10) : 0;

    pending = { line, quote: sel.toString() };
    popupQuote.textContent = pending.quote;
    popup.style.top = addBtn.style.top;
    popup.style.left = addBtn.style.left;
    addBtn.hidden = true;
    popup.hidden = false;
    popupText.value = '';
    popupText.focus();
    sel.removeAllRanges();
  });

  function closePopup() {
    popup.hidden = true;
    pending = null;
  }

  function saveComment() {
    if (!pending || !popupText.value.trim()) {
      return;
    }
    vscode.postMessage({
      type: 'addComment',
      line: pending.line,
      quote: pending.quote,
      text: popupText.value.trim()
    });
    closePopup();
  }

  popupSave.addEventListener('click', saveComment);
  popupCancel.addEventListener('click', closePopup);
  popupText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      saveComment();
    } else if (e.key === 'Escape') {
      closePopup();
    }
  });

  submitBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'submitToCopilot' });
  });

  vscode.postMessage({ type: 'ready' });
})();
