// Lightweight helper extracted from config-dialog.tsx so ConfigDialog (and @base-ui/react/dialog) stays out of the entry chunk.

/** The prompt box of the shown tab (session or new-session tab); hidden tabs' boxes have no layout box. */
// Split view (GH-356): the prompt box of the active split only, never the other split's (focusing it would make that split active). The split has none (permission panel, subagent view): null.
export const shownPrompt = () => {
  const find = (root: ParentNode) => root.querySelectorAll<HTMLElement>('textarea[data-prompt]');
  // GH-401: a docked session's prompt box is never the shown tab's.
  const own = (root: ParentNode) => [...find(root)].filter((el) => !el.closest("[data-docked-session]"));
  if (document.querySelector('[data-testid="split"]')) {
    const active = document.querySelector('[data-testid="split"][data-active]');
    return (active && own(active)[0]) || null;
  }
  return own(document).find((el) => el.offsetParent) ?? null;
};
