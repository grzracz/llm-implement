import * as vscode from "vscode";
import * as path from "path";

const FILE_PATTERNS = "**/*.*";
const EXCLUDE_PATTERNS =
  "**/node_modules/**,**/dist/**,**/build/**,**/.git/**,**/vendor/**";

let selectedModel: vscode.LanguageModelChat | undefined;

async function getProjectTree(
  workspaceFolder: vscode.WorkspaceFolder
): Promise<string[]> {
  try {
    const files = await vscode.workspace.findFiles(
      new vscode.RelativePattern(workspaceFolder, FILE_PATTERNS),
      EXCLUDE_PATTERNS,
      500
    );
    return files
      .map((uri) => path.relative(workspaceFolder.uri.fsPath, uri.fsPath))
      .sort();
  } catch (error) {
    console.error("Failed to get project tree:", error);
    return [];
  }
}
async function readFiles(
  workspaceFolder: vscode.WorkspaceFolder,
  filePaths: string[]
): Promise<{ content: string; totalBytes: number }> {
  const MAX_FILES = 10;
  const MAX_FILE_SIZE = 10000;

  let totalBytes = 0;
  const limitedPaths = filePaths.slice(0, MAX_FILES);

  const results = await Promise.all(
    limitedPaths.map(async (filePath) => {
      const uri = vscode.Uri.joinPath(workspaceFolder.uri, filePath);
      try {
        const content = await vscode.workspace.fs.readFile(uri);
        const text = new TextDecoder("utf-8").decode(content);
        totalBytes += text.length;

        const isTruncated = text.length > MAX_FILE_SIZE;
        const displayText = isTruncated ? text.slice(0, MAX_FILE_SIZE) : text;
        const truncatedLabel = isTruncated ? " (truncated)" : "";

        return `\n\n=== ${filePath}${truncatedLabel} ===\n${displayText}`;
      } catch (error) {
        console.error(`Failed to read file ${filePath}:`, error);
        return "";
      }
    })
  );

  return {
    content: results.filter(Boolean).join(""),
    totalBytes,
  };
}

function extractCode(response: string): string {
  const codeBlockMatch = response.match(/```[\w]*\n([\s\S]*?)```/);
  if (codeBlockMatch) {
    return codeBlockMatch[1].trim();
  }
  return response.trim();
}

async function streamResponse(
  response: vscode.LanguageModelChatResponse,
  token: vscode.CancellationToken
): Promise<string> {
  let result = "";
  for await (const chunk of response.text) {
    if (token.isCancellationRequested) break;
    result += chunk;
  }
  return result;
}

function getLanguageId(editor: vscode.TextEditor): string {
  return editor.document.languageId;
}

function getSurroundingContext(
  editor: vscode.TextEditor,
  selection: vscode.Selection
): string {
  const document = editor.document;
  const startLine = Math.max(0, selection.start.line - 20);
  const endLine = Math.min(document.lineCount - 1, selection.end.line + 20);

  const beforeRange = new vscode.Range(
    startLine,
    0,
    selection.start.line,
    selection.start.character
  );
  const afterRange = new vscode.Range(
    selection.end.line,
    selection.end.character,
    endLine,
    document.lineAt(endLine).text.length
  );

  return `// Before selection:\n${document.getText(
    beforeRange
  )}\n\n// After selection:\n${document.getText(afterRange)}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function getModelLabel(model: vscode.LanguageModelChat): string {
  return `${model.vendor} / ${model.family} / ${model.id}`;
}

async function selectModel(): Promise<vscode.LanguageModelChat | undefined> {
  const models = await vscode.lm.selectChatModels();

  if (!models.length) {
    vscode.window.showErrorMessage(
      "No language models available. Install GitHub Copilot or another LM extension."
    );
    return undefined;
  }

  if (models.length === 1) {
    selectedModel = models[0];
    vscode.window.showInformationMessage(
      `Using model: ${getModelLabel(selectedModel)}`
    );
    return selectedModel;
  }

  const items = models.map((model) => ({
    label: getModelLabel(model),
    description: `Max tokens: ${model.maxInputTokens}`,
    model,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a language model",
    title: "Available Language Models",
  });

  if (picked) {
    selectedModel = picked.model;
    vscode.window.showInformationMessage(
      `Selected: ${getModelLabel(selectedModel)}`
    );
    return selectedModel;
  }

  return undefined;
}

async function getOrSelectModel(): Promise<
  vscode.LanguageModelChat | undefined
> {
  if (selectedModel) {
    const models = await vscode.lm.selectChatModels();
    const stillAvailable = models.find((m) => m.id === selectedModel!.id);
    if (stillAvailable) {
      return selectedModel;
    }
    selectedModel = undefined;
  }
  return selectModel();
}

export function activate(context: vscode.ExtensionContext) {
  const selectModelCommand = vscode.commands.registerCommand(
    "extension.selectModel",
    async () => {
      await selectModel();
    }
  );

  const showModelCommand = vscode.commands.registerCommand(
    "extension.showCurrentModel",
    async () => {
      if (selectedModel) {
        vscode.window.showInformationMessage(
          `Current model: ${getModelLabel(selectedModel)}`
        );
      } else {
        vscode.window.showInformationMessage(
          "No model selected. Run 'Select Language Model' first."
        );
      }
    }
  );

  const fixCommand = vscode.commands.registerCommand(
    "extension.fixWithComment",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage("No active editor");
        return;
      }

      const selection = editor.selection;
      if (selection.isEmpty) {
        vscode.window.showWarningMessage("No text selected");
        return;
      }

      const workspaceFolder = vscode.workspace.getWorkspaceFolder(
        editor.document.uri
      );
      if (!workspaceFolder) {
        vscode.window.showWarningMessage("No workspace folder");
        return;
      }

      const model = await getOrSelectModel();
      if (!model) {
        return;
      }

      const cts = new vscode.CancellationTokenSource();
      context.subscriptions.push(cts);

      const startTime = Date.now();

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Improving code (${model.family})`,
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => cts.cancel());

          try {
            const selectedText = editor.document.getText(selection);
            const selectedLines = selectedText.split("\n").length;
            const currentFile = path.relative(
              workspaceFolder.uri.fsPath,
              editor.document.uri.fsPath
            );
            const languageId = getLanguageId(editor);
            const surroundingContext = getSurroundingContext(editor, selection);

            progress.report({ message: `Scanning project...` });
            const scanStart = Date.now();
            const projectFiles = await getProjectTree(workspaceFolder);
            const scanDuration = Date.now() - scanStart;

            progress.report({
              message: `Found ${projectFiles.length} files (${formatDuration(
                scanDuration
              )}). Analyzing...`,
            });
            const analysisPrompt = [
              vscode.LanguageModelChatMessage.User(
                `Project files:\n${projectFiles.join(
                  "\n"
                )}\n\nCurrent file: ${currentFile}\nLanguage: ${languageId}\n\nCode:\n${selectedText}\n\nList only the file paths needed to understand this code (max 5, one per line, no explanations):`
              ),
            ];

            const analysisResponse = await model.sendRequest(
              analysisPrompt,
              {},
              cts.token
            );
            const neededFilesText = await streamResponse(
              analysisResponse,
              cts.token
            );

            const neededFiles = neededFilesText
              .split("\n")
              .map((line) => line.replace(/^[-*\d.)\s]+/, "").trim())
              .filter(
                (line) =>
                  line &&
                  !line.startsWith("#") &&
                  !line.startsWith("//") &&
                  line.includes(".")
              )
              .slice(0, 5);

            progress.report({
              message: `Reading ${neededFiles.length} context files...`,
            });
            const readStart = Date.now();
            const { content: fileContext, totalBytes: contextBytes } =
              await readFiles(workspaceFolder, neededFiles);
            const readDuration = Date.now() - readStart;

            progress.report({
              message: `Loaded ${formatBytes(contextBytes)} from ${
                neededFiles.length
              } files (${formatDuration(readDuration)}). Generating...`,
            });
            const fixPrompt = [
              vscode.LanguageModelChatMessage.User(
                `Language: ${languageId}
File: ${currentFile}

Surrounding context:
${surroundingContext}

Referenced files:${fileContext}

Selected code to improve:
\`\`\`${languageId}
${selectedText}
\`\`\`

Instructions:
- Implement features described in comments
- Fix any bugs or errors
- Improve performance where possible
- Add better error handling
- Use cleaner, more idiomatic ${languageId} syntax
- Follow ${languageId} best practices

If no improvements are needed, respond with the original code only.
Return ONLY the improved code in a code block. No explanations or additional text.`
              ),
            ];

            const fixResponse = await model.sendRequest(
              fixPrompt,
              {},
              cts.token
            );
            const rawResponse = await streamResponse(fixResponse, cts.token);
            const fixedCode = extractCode(rawResponse);

            const totalDuration = Date.now() - startTime;
            const newLines = fixedCode.split("\n").length;
            const linesDiff = newLines - selectedLines;
            const linesDiffStr =
              linesDiff >= 0 ? `+${linesDiff}` : `${linesDiff}`;

            if (fixedCode === selectedText.trim()) {
              vscode.window.showInformationMessage(
                `No improvements found (${formatDuration(totalDuration)}, ${
                  projectFiles.length
                } files scanned)`
              );
              return;
            }

            await editor.edit((editBuilder) => {
              editBuilder.replace(selection, fixedCode);
            });
          } catch (error) {
            const elapsed = Date.now() - startTime;
            if (!cts.token.isCancellationRequested) {
              vscode.window.showErrorMessage(
                `Error after ${formatDuration(elapsed)}: ${
                  error instanceof Error ? error.message : "Unknown error"
                }`
              );
            }
          }
        }
      );

      cts.dispose();
    }
  );

  context.subscriptions.push(selectModelCommand, showModelCommand, fixCommand);
}

export function deactivate() {}
