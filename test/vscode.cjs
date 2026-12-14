const commands = new Map();
const item = { show() {}, dispose() {} };
const disposable = { dispose() {} };

module.exports = {
  item,
  commands: {
    registerCommand(name, handler) {
      commands.set(name, handler);
      return disposable;
    },
    refresh: () => commands.get("githubStatus.refresh")(),
  },
  window: { createStatusBarItem: () => item },
  StatusBarAlignment: { Left: 1 },
  ThemeColor: class {},
  MarkdownString: class {},
  workspace: {
    getConfiguration: () => ({ get: (_, fallback) => fallback }),
    onDidChangeConfiguration: () => disposable,
  },
};
