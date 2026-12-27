import { useApp } from "../store";
import { Modal } from "./Modal";

const GROUPS: [string, [string, string][]][] = [
  [
    "Sessions",
    [
      ["Ctrl+Shift+T", "New session"],
      ["Ctrl+Shift+R", "Open an existing conversation"],
      ["Ctrl+Shift+W", "Close the focused pane"],
      ["F2", "Rename"],
      ["Ctrl+Shift+M", "Claude's conversation / terminal"],
      ["Ctrl+Shift+J", "Next session that needs you"],
    ],
  ],
  [
    "Tabs and panes",
    [
      ["Ctrl+Tab / Ctrl+Shift+Tab", "Next / previous tab of the project"],
      ["Ctrl+PgDn / Ctrl+PgUp", "Next / previous tab of the project"],
      ["Alt+1…9", "Go to tab (9 = last)"],
      ["Alt+PgDn / Alt+PgUp", "Next / previous project"],
      ["Ctrl+Shift+E", "Split side by side"],
      ["Ctrl+Shift+O", "Split below"],
      ["Ctrl+Shift+←↑→↓", "Move to the neighbouring pane"],
      ["Ctrl+Shift+Z", "Zoom the pane"],
    ],
  ],
  [
    "App",
    [
      ["Ctrl+Shift+P", "Command palette"],
      ["Ctrl+Shift+H", "Home"],
      ["Ctrl+Shift+B", "Show / hide the sidebar"],
      ["Ctrl+Shift+F", "Show / hide the files panel"],
      ["Ctrl+Shift+C / V", "Copy / paste in the terminal"],
      ["F1", "This list"],
    ],
  ],
];

export function ShortcutsHelp() {
  const close = () => useApp.setState({ shortcutsOpen: false });
  return (
    <Modal title="Keyboard shortcuts" onClose={close} wide>
      <div className="shortcut-groups">
        {GROUPS.map(([title, rows]) => (
          <section key={title}>
            <h3>{title}</h3>
            <table className="shortcut-table">
              <tbody>
                {rows.map(([keys, what]) => (
                  <tr key={keys + what}>
                    <td>
                      <kbd>{keys}</kbd>
                    </td>
                    <td>{what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
      <p className="muted small">
        Plain Ctrl+C, Ctrl+R, Ctrl+K, Ctrl+B… always reach the agent. Shortcuts follow the letter on the key, so they also
        work on AZERTY.
      </p>
      <div className="modal-actions">
        <button className="primary" onClick={close}>
          Close
        </button>
      </div>
    </Modal>
  );
}
