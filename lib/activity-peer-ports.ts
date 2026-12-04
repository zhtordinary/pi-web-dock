/** Project the configured Reader HTTPS port onto its fixed preview counterpart. */
export function applyPreviewPeerPort(target: URL): void {
  if (target.port === "30143") target.port = "30144";
}
