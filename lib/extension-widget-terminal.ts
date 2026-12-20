export const DEFAULT_EXTENSION_WIDGET_COLUMNS = 92;
export const DEFAULT_EXTENSION_WIDGET_ROWS = 40;

export interface HeadlessExtensionWidgetTerminal {
  readonly columns: number;
  readonly rows: number;
  readonly kittyProtocolActive: false;
}

export interface HeadlessExtensionWidgetTui {
  readonly terminal: HeadlessExtensionWidgetTerminal;
  requestRender(force?: boolean): void;
  /** Browser-hosted widgets cannot hand the real terminal to an extension. */
  stop(): never;
  start(): never;
}

export const NO_TERMINAL_HANDOVER =
  "Pi Web draws this extension's widget in the browser and has no terminal to hand over (tui.stop/tui.start)";

function noTerminalHandover(): never {
  throw new Error(NO_TERMINAL_HANDOVER);
}

export function createHeadlessExtensionWidgetTui(
  requestRender: (force?: boolean) => void,
  columns = DEFAULT_EXTENSION_WIDGET_COLUMNS,
  rows = DEFAULT_EXTENSION_WIDGET_ROWS,
): HeadlessExtensionWidgetTui {
  const terminal = Object.freeze({
    columns,
    rows,
    kittyProtocolActive: false as const,
  });

  return Object.freeze({ terminal, requestRender, stop: noTerminalHandover, start: noTerminalHandover });
}
