import * as vscode from 'vscode';
import MarkdownIt from 'markdown-it';
import * as crypto from 'crypto';

interface ReviewComment {
  id: string;
  line: number; // 0-based line in the markdown source
  quote: string; // the text the user selected in the preview
  text: string; // the review comment itself
  resolved: boolean;
  createdAt: number;
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });

// Stamp block-level tokens with their source line so the webview can anchor
// comments back to positions in the markdown file.
md.core.ruler.push('source_line_map', (state) => {
  for (const token of state.tokens) {
    if (token.map && token.type !== 'inline') {
      token.attrSet('data-line', String(token.map[0]));
    }
  }
  return true;
});

class CommentStore {
  constructor(private readonly state: vscode.Memento) {}

  private key(uri: vscode.Uri): string {
    return `comments:${uri.toString()}`;
  }

  get(uri: vscode.Uri): ReviewComment[] {
    return this.state.get<ReviewComment[]>(this.key(uri), []);
  }

  async save(uri: vscode.Uri, comments: ReviewComment[]): Promise<void> {
    await this.state.update(this.key(uri), comments);
  }
}

class ReviewPanel {
  static readonly panels = new Map<string, ReviewPanel>();

  private readonly disposables: vscode.Disposable[] = [];
  private renderTimer: NodeJS.Timeout | undefined;

  static show(context: vscode.ExtensionContext, store: CommentStore, document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const existing = ReviewPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    ReviewPanel.panels.set(key, new ReviewPanel(context, store, document));
  }

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: CommentStore,
    private readonly document: vscode.TextDocument,
    private readonly panel: vscode.WebviewPanel = vscode.window.createWebviewPanel(
      'markdownReview',
      `Review: ${document.uri.path.split('/').pop()}`,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
      }
    )
  ) {
    this.panel.webview.html = this.getHtml();

    this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);

    vscode.workspace.onDidChangeTextDocument(
      (e) => {
        if (e.document.uri.toString() === this.document.uri.toString()) {
          this.scheduleRender();
        }
      },
      null,
      this.disposables
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private dispose(): void {
    ReviewPanel.panels.delete(this.document.uri.toString());
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
    }
    this.disposables.forEach((d) => d.dispose());
  }

  private scheduleRender(): void {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
    }
    this.renderTimer = setTimeout(() => this.refresh(), 250);
  }

  refresh(): void {
    this.panel.webview.postMessage({
      type: 'render',
      html: md.render(this.document.getText()),
      comments: this.store.get(this.document.uri)
    });
  }

  private async onMessage(msg: any): Promise<void> {
    const uri = this.document.uri;
    switch (msg.type) {
      case 'ready': {
        this.refresh();
        break;
      }
      case 'addComment': {
        const comments = this.store.get(uri);
        comments.push({
          id: crypto.randomUUID(),
          line: typeof msg.line === 'number' ? msg.line : 0,
          quote: String(msg.quote ?? '').slice(0, 500),
          text: String(msg.text ?? ''),
          resolved: false,
          createdAt: Date.now()
        });
        await this.store.save(uri, comments);
        this.refresh();
        break;
      }
      case 'deleteComment': {
        await this.store.save(uri, this.store.get(uri).filter((c) => c.id !== msg.id));
        this.refresh();
        break;
      }
      case 'toggleResolved': {
        const comments = this.store.get(uri);
        const target = comments.find((c) => c.id === msg.id);
        if (target) {
          target.resolved = !target.resolved;
          await this.store.save(uri, comments);
        }
        this.refresh();
        break;
      }
      case 'goToSource': {
        const line = Math.min(Math.max(0, msg.line ?? 0), this.document.lineCount - 1);
        const editor = await vscode.window.showTextDocument(this.document, {
          viewColumn: vscode.ViewColumn.One,
          preserveFocus: false
        });
        const pos = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        break;
      }
      case 'submitToCopilot': {
        await submitCommentsToCopilot(this.document, this.store);
        break;
      }
      case 'reanchor': {
        // The webview re-locates each comment's quote after every render and
        // reports corrected source lines, so anchors follow edits to the file.
        const updates: { id: string; line: number }[] = Array.isArray(msg.updates) ? msg.updates : [];
        if (updates.length > 0) {
          const comments = this.store.get(uri);
          for (const u of updates) {
            const target = comments.find((c) => c.id === u.id);
            if (target && typeof u.line === 'number' && u.line >= 0) {
              target.line = u.line;
            }
          }
          // Save silently; the webview already shows the corrected lines.
          await this.store.save(uri, comments);
        }
        break;
      }
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'preview.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'preview.css'));

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} https: data:;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
</head>
<body>
  <div id="toolbar">
    <span id="comment-count"></span>
    <button id="submit-btn" title="Send all open comments to Copilot Chat">Submit to Copilot</button>
  </div>
  <div id="layout">
    <div id="content"></div>
    <div id="sidebar">
      <h3>Review comments</h3>
      <div id="comment-list"></div>
    </div>
  </div>
  <div id="add-comment-btn" hidden>&#128172; Add comment</div>
  <div id="comment-popup" hidden>
    <div id="popup-quote"></div>
    <textarea id="popup-text" rows="3" placeholder="Leave a review comment... (Ctrl+Enter to save)"></textarea>
    <div id="popup-actions">
      <button id="popup-cancel">Cancel</button>
      <button id="popup-save">Comment</button>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

async function submitCommentsToCopilot(document: vscode.TextDocument, store: CommentStore): Promise<void> {
  const open = store.get(document.uri).filter((c) => !c.resolved);
  if (open.length === 0) {
    vscode.window.showInformationMessage('No open review comments to submit.');
    return;
  }

  const relPath = vscode.workspace.asRelativePath(document.uri, false);
  const parts: string[] = [
    `I reviewed the markdown file \`${relPath}\` and left ${open.length} inline comment${open.length === 1 ? '' : 's'}.`,
    `Please address each comment by editing that file. Keep unrelated content unchanged.`,
    ''
  ];
  open
    .slice()
    .sort((a, b) => a.line - b.line)
    .forEach((c, i) => {
      parts.push(`Comment ${i + 1} (around line ${c.line + 1}):`);
      if (c.quote.trim()) {
        parts.push(`> ${c.quote.trim().replace(/\n/g, '\n> ')}`);
      }
      parts.push(`Feedback: ${c.text}`, '');
    });
  const prompt = parts.join('\n');

  let submitted = false;
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: prompt,
      mode: 'agent'
    });
    submitted = true;
  } catch {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showWarningMessage(
      'Could not open Copilot Chat automatically. The review prompt was copied to your clipboard - paste it into Copilot Chat.'
    );
  }

  if (submitted) {
    // Antigravity-style: submitted comments are auto-resolved. They stay
    // visible (dimmed) in the sidebar as a record of what was requested.
    const all = store.get(document.uri);
    const submittedIds = new Set(open.map((c) => c.id));
    for (const c of all) {
      if (submittedIds.has(c.id)) {
        c.resolved = true;
      }
    }
    await store.save(document.uri, all);
    ReviewPanel.panels.get(document.uri.toString())?.refresh();
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const store = new CommentStore(context.workspaceState);

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownReview.openPreview', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'markdown') {
        vscode.window.showWarningMessage('Open a markdown file first, then run this command.');
        return;
      }
      ReviewPanel.show(context, store, editor.document);
    }),

    vscode.commands.registerCommand('markdownReview.submitToCopilot', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'markdown') {
        vscode.window.showWarningMessage('Open a markdown file first, then run this command.');
        return;
      }
      await submitCommentsToCopilot(editor.document, store);
    }),

    vscode.commands.registerCommand('markdownReview.clearComments', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'markdown') {
        vscode.window.showWarningMessage('Open a markdown file first, then run this command.');
        return;
      }
      await store.save(editor.document.uri, []);
      ReviewPanel.panels.get(editor.document.uri.toString())?.refresh();
      vscode.window.showInformationMessage('Cleared all review comments for this file.');
    })
  );
}

export function deactivate(): void {}
