import * as assert from "assert";
import * as vscode from "vscode";

suite("Extension Test Suite", () => {
  vscode.window.showInformationMessage("Start all tests.");

  test("Sample test", () => {
    assert.strictEqual(-1, [1, 2, 3].indexOf(5));
    assert.strictEqual(-1, [1, 2, 3].indexOf(0));
  });

  test("Extension should be present", () => {
    assert.ok(vscode.extensions.getExtension("grzracz.llm-implement"));
  });

  test("Commands should be registered", async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes("extension.fixWithComment"));
    assert.ok(commands.includes("extension.selectModel"));
    assert.ok(commands.includes("extension.showCurrentModel"));
  });

  test("Extension should activate", async () => {
    const ext = vscode.extensions.getExtension("grzracz.llm-implement");
    await ext?.activate();
    assert.ok(ext?.isActive);
  });
});
