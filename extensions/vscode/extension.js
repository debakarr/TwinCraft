// Explorer commands that open a comparison in TwinCraft. The paths are passed
// as arguments (no shell), so file names cannot inject commands.
const vscode = require("vscode");
const { spawn } = require("node:child_process");

let selected;

function open(left, right) {
  const exe = vscode.workspace.getConfiguration("twincraft").get("executablePath") || "twincraft";
  const child = spawn(exe, [left, right], { detached: true, stdio: "ignore" });
  child.on("error", (err) =>
    vscode.window.showErrorMessage(`Could not start "${exe}": ${err.message}. Set twincraft.executablePath.`)
  );
  child.unref();
}

function activate(context) {
  const add = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  add("twincraft.selectForCompare", (uri) => {
    if (!uri) return;
    selected = uri.fsPath;
    vscode.window.setStatusBarMessage(`TwinCraft: ${selected} selected for compare`, 4000);
  });

  add("twincraft.compareWithSelected", (uri) => {
    if (!uri) return;
    if (!selected) {
      vscode.window.showInformationMessage("Select an item first: TwinCraft: Select for Compare.");
      return;
    }
    open(selected, uri.fsPath);
  });

  add("twincraft.compareSelected", (_uri, uris) => {
    if (!Array.isArray(uris) || uris.length !== 2) {
      vscode.window.showInformationMessage("Select exactly two items in the Explorer.");
      return;
    }
    open(uris[0].fsPath, uris[1].fsPath);
  });
}

function deactivate() {
  selected = undefined;
}

module.exports = { activate, deactivate };
