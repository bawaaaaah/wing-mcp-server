import { useQueryClient } from "@tanstack/react-query";
import { useState, type SyntheticEvent, type JSX } from "react";
import { ApiError, apiFetch } from "../api/client.js";
import { usePasskeys, type PasskeySummary } from "../api/queries.js";
import { describePasskeyError, passkeysUsableHere, registerPasskey } from "../auth/passkeys.js";
import { useConfirm } from "./ConfirmDialog.js";
import { useUnsavedWarning } from "./unsaved.js";

function formatDate(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleString() : "Never";
}

export function PasskeysCard(): JSX.Element {
  const queryClient = useQueryClient();
  const passkeysQuery = usePasskeys();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A removal that failed: said at its row, next to its Remove button (it was under "Add a passkey", far below). */
  const [removeError, setRemoveError] = useState<{ id: string; text: string } | null>(null);
  const usable = passkeysUsableHere();
  const confirm = useConfirm();
  // A name typed and not added yet is unsaved as any edit: another operator signing in drops it with
  // the page and the notice names it, Sign out and leaving the page ask first.
  useUnsavedWarning(name.trim() !== "", "Passkey name");

  async function handleAdd(event: SyntheticEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await registerPasskey(name);
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["passkeys"] });
    } catch (err) {
      setError(`Could not add the passkey: ${describePasskeyError(err) || "the server did not say why"}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(passkey: PasskeySummary): Promise<void> {
    const ok = await confirm({
      title: `Remove the passkey “${passkey.name}”?`,
      message: <p>Browsers signed in with it will be signed out.</p>,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) {
      return;
    }
    setRemoveError(null);
    try {
      await apiFetch("/api/auth/passkeys/" + encodeURIComponent(passkey.id), { method: "DELETE" });
    } catch (err) {
      setRemoveError({ id: passkey.id, text: `Could not remove the passkey “${passkey.name}”: ${describePasskeyError(err) || "the server did not say why"}` });
      return;
    }
    // Removing the passkey this very browser signed in with also closed this session.
    try {
      await apiFetch("/api/auth/verify");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        window.location.assign("/");
        return;
      }
    }
    await queryClient.invalidateQueries({ queryKey: ["passkeys"] });
  }

  return (
    <section className="card">
      <h3>Passkeys</h3>
      <p className="meters-status">
        Sign in to this dashboard — and approve OAuth clients like claude.ai — with Touch ID, Face ID, Windows Hello or
        a security key instead of the access token. A passkey is tied to the address it was created on: create it
        from the address you'll sign in from. The access token keeps working everywhere as a fallback.
      </p>

      {passkeysQuery.isLoading && <p>Loading passkeys...</p>}
      {passkeysQuery.isError && <p className="error">Could not read the passkeys: {(passkeysQuery.error as Error).message}</p>}
      {passkeysQuery.data && passkeysQuery.data.passkeys.length === 0 && <p>No passkey registered yet.</p>}
      {passkeysQuery.data && passkeysQuery.data.passkeys.length > 0 && (
        <div className="table-scroll">
          {/* On a phone each passkey is a block of its own, as the OAuth clients are (styles.css): the
              table scrolled sideways with "Remove" off-screen. The roles keep it a table to screen readers. */}
          <table className="plugin-table passkeys-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader">Name</th>
                <th role="columnheader">Address</th>
                <th role="columnheader">Created</th>
                <th role="columnheader">Last used</th>
                <th role="columnheader">
                  <span className="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {passkeysQuery.data.passkeys.map((passkey) => (
                <tr key={passkey.id} role="row">
                  <td role="cell" className="passkeys-table__name">
                    {passkey.name}
                  </td>
                  <td role="cell" data-label="Address">
                    <code>{passkey.rpId}</code>
                  </td>
                  <td role="cell" data-label="Created">
                    {formatDate(passkey.createdAt)}
                  </td>
                  <td role="cell" data-label="Last used">
                    {formatDate(passkey.lastUsedAt)}
                  </td>
                  <td role="cell" className="passkeys-table__action">
                    <button type="button" className="copy-button" aria-label={`Remove passkey ${passkey.name}`} onClick={() => void handleRemove(passkey)}>
                      Remove
                    </button>
                    {/* Mounted with the row (a live region there before it fills): a failed removal is read out, by its button. */}
                    <div role="alert" className="passkeys-table__error">
                      {removeError?.id === passkey.id && <p className="error">{removeError.text}</p>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {usable ? (
        <form className="passkey-add" onSubmit={(event) => void handleAdd(event)}>
          <input
            type="text"
            aria-label="New passkey name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Name (e.g. MacBook Touch ID)"
            maxLength={64}
          />
          <button type="submit" className="copy-button" disabled={busy}>
            {busy ? "Waiting for passkey..." : "Add a passkey"}
          </button>
        </form>
      ) : (
        <p className="meters-status">
          Passkeys can't be used from this address — they need HTTPS (the server's public URL) or localhost.
        </p>
      )}
      {/* Mounted with the card (a live region there before it fills): a failed add is read out. */}
      <div role="alert">{error && <p className="error">{error}</p>}</div>
    </section>
  );
}
