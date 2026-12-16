import type { JSX } from "react";
import { useConfirm } from "./ConfirmDialog.js";
import { useOAuthClients, useRevokeOAuthClient, type OAuthClientSummary } from "../api/queries.js";

function formatDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "—";
}

/** A failure said with what failed: a bare "Internal Server Error" under the table named nothing. */
export function failureText(what: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return `${what}: ${reason || "the server did not say why"}`;
}

/** The name a client is shown by (its id when it registered none). */
function clientLabel(client: OAuthClientSummary): string {
  return client.clientName ?? client.clientId;
}

/**
 * Every OAuth client (claude.ai's connector and the like) that registered with this server. Each
 * holds tokens of its own, valid on /mcp only, so one can be cut off here without rotating the
 * master token every other client shares.
 */
export function OAuthClientsCard(): JSX.Element {
  const clientsQuery = useOAuthClients();
  const revoke = useRevokeOAuthClient();
  const confirm = useConfirm();
  // The client the failed revoke was for, by name: it may be gone from the list since.
  const revokedClient = clientsQuery.data?.clients.find((client) => client.clientId === revoke.variables);
  const revokedLabel = revokedClient ? clientLabel(revokedClient) : (revoke.variables ?? "");

  async function handleRevoke(client: OAuthClientSummary): Promise<void> {
    const label = clientLabel(client);
    const ok = await confirm({
      title: `Revoke “${label}”?`,
      message: <p>It loses access to /mcp at once and has to be approved again.</p>,
      confirmLabel: "Revoke",
      danger: true,
    });
    if (ok) {
      revoke.mutate(client.clientId);
    }
  }

  return (
    <section className="card">
      <h3>OAuth clients</h3>
      <p className="meters-status">
        Clients that connected through the OAuth flow (claude.ai and other remote connectors). Each one holds its own
        tokens, good for the MCP endpoint only — never the server's auth token — so revoking one here leaves every other
        client connected.
      </p>
      {clientsQuery.isLoading && <p>Loading OAuth clients...</p>}
      {clientsQuery.isError && <p className="error">{failureText("Could not read the OAuth clients", clientsQuery.error)}</p>}
      {clientsQuery.data && clientsQuery.data.clients.length === 0 && <p>No OAuth client has registered yet.</p>}
      {clientsQuery.data && clientsQuery.data.clients.length > 0 && (
        <div className="table-scroll">
          {/* On a phone each client is a block of its own (oauth-clients in styles.css), its name on top:
              the table scrolled sideways with the name column off-screen. The roles keep it a table to
              screen readers once its display is no longer one. */}
          <table className="plugin-table oauth-clients" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader">Client</th>
                <th role="columnheader">Redirects to</th>
                <th role="columnheader">Registered</th>
                <th role="columnheader">Active grants</th>
                <th role="columnheader">Last token</th>
                <th role="columnheader">
                  <span className="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {clientsQuery.data.clients.map((client) => (
                <tr key={client.clientId} role="row">
                  <td role="cell" className="oauth-clients__name">
                    {client.clientName ?? <code>{client.clientId}</code>}
                  </td>
                  <td role="cell" data-label="Redirects to">
                    {client.redirectUris.map((uri) => (
                      <div key={uri}>
                        <code>{uri}</code>
                      </div>
                    ))}
                  </td>
                  <td role="cell" data-label="Registered">{formatDate(client.registeredAt)}</td>
                  <td role="cell" data-label="Active grants">{client.activeGrants}</td>
                  <td role="cell" data-label="Last token">{formatDate(client.lastTokenIssuedAt)}</td>
                  <td role="cell">
                    <button
                      type="button"
                      className="copy-button"
                      disabled={revoke.isPending}
                      aria-label={`Revoke ${clientLabel(client)}`}
                      onClick={() => void handleRevoke(client)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {/* Mounted with the card (a live region there before it fills): a failed revoke is read out. */}
      <div role="alert">{revoke.isError && <p className="error">{failureText(`Could not revoke the client “${revokedLabel}”`, revoke.error)}</p>}</div>
    </section>
  );
}
