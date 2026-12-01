import { useEffect, useState } from "react";
import {
  ArrowDownToLine,
  Check,
  LockKeyhole,
  LogOut,
  Plus,
  ShieldCheck,
  Users,
} from "lucide-react";
import { api, setTimezone, today } from "./ledger.js";
import { Dialog } from "./Dialogs.jsx";

const roleNames = { owner: "Owner", staff: "Staff", cashier: "Cashier", bookkeeper: "Bookkeeper", warehouse: "Warehouse" };

export default function Administration({
  session,
  reloadSession,
  onSignOut,
  notify,
}) {
  const owner = session.user.role === "owner";
  const [users, setUsers] = useState([]),
    [events, setEvents] = useState([]),
    [ops, setOps] = useState(null);
  const [dialog, setDialog] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [business, setBusiness] = useState(session.business);
  async function refresh() {
    if (!owner) return;
    try {
      const [team, audit, operations] = await Promise.all([
        api("/team"),
        api("/audit"),
        api("/operations"),
      ]);
      setUsers(team.users);
      setEvents(audit.events);
      setOps(operations);
    } catch (err) {
      setError(err.message);
    }
  }
  useEffect(() => {
    refresh();
  }, [owner]);
  async function action(operation, message) {
    setBusy(true);
    setError("");
    try {
      await operation();
      setDialog(null);
      notify(message);
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function saveProfile(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      const result = await api("/business", {
        businessName: form.get("businessName"),
        timezone: form.get("timezone"),
      });
      setBusiness(result);
      setTimezone(result.timezone);
      await reloadSession();
    }, "Business settings saved.");
  }
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (dialog === "password") {
      if (form.get("password") !== form.get("confirm")) {
        setError("The new passwords do not match.");
        return;
      }
      return action(async () => {
        await api("/auth/password", {
          currentPassword: form.get("current"),
          newPassword: form.get("password"),
        });
        await reloadSession();
      }, "Password changed. Other sessions have been signed out.");
    }
    if (dialog === "team")
      return action(
        () =>
          api("/team", {
            username: form.get("username"),
            displayName: form.get("displayName"),
            password: form.get("password"),
            role: form.get("role"),
          }),
        "Team member added. Share their sign-in details privately.",
      );
    if (dialog?.type === "member")
      return action(async () => {
        const body = {
          displayName: form.get("displayName"),
          role: form.get("role"),
          disabled: form.get("disabled") === "on",
        };
        if (form.get("password")) body.password = form.get("password");
        await api("/team/" + dialog.user.id, body);
        await reloadSession();
      }, "Team access updated.");
    if (dialog === "backup") {
      if (form.get("passphrase") !== form.get("confirm")) {
        setError("The backup passphrases do not match.");
        return;
      }
      await action(async () => {
        const response = await fetch("/api/backup", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Minute-Book": "1" },
          body: JSON.stringify({ passphrase: form.get("passphrase") }),
        });
        if (!response.ok) {
          const result = await response.json();
          throw new Error(result.error || "Backup failed.");
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = `opentin-minute-book-${today()}.otmb`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, "Encrypted backup prepared. Keep its passphrase in a separate safe place.");
    }
  }
  const member = dialog?.type === "member" ? dialog.user : null;
  return (
    <>
      {error && !dialog && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="admin-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">YOUR ACCOUNT</p>
              <h2>{session.user.displayName}</h2>
              <p>
                {session.user.username} · {roleNames[session.user.role] || session.user.role}
              </p>
            </div>
            <ShieldCheck size={24} />
          </div>
          <div className="padded admin-actions">
            <button
              className="button secondary"
              onClick={() => {
                setError("");
                setDialog("password");
              }}
            >
              <LockKeyhole size={17} />
              Change password
            </button>
            <button
              className="button secondary"
              onClick={() => action(onSignOut, "Signed out.")}
              disabled={busy}
            >
              <LogOut size={17} />
              Sign out
            </button>
          </div>
          <p className="panel-note">
            Your sign-in expires after 12 hours. Account changes can revoke
            access immediately.
          </p>
        </section>
        {owner && (
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">BUSINESS DETAILS</p>
                <h2>Make it your own.</h2>
              </div>
            </div>
            <form className="padded" onSubmit={saveProfile}>
              <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
              <label className="field">
                Business name
                <input
                  name="businessName"
                  defaultValue={business.businessName}
                  maxLength={80}
                  required
                />
              </label>
              <label className="field">
                Operating timezone
                <select name="timezone" defaultValue={business.timezone}>
                  {[
                    "America/Edmonton",
                    "America/Vancouver",
                    "America/Winnipeg",
                    "America/Toronto",
                    "America/Halifax",
                    "America/St_Johns",
                    "America/Regina",
                    "UTC",
                  ].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
                <small>
                  Used for new entries and reporting dates. Existing dated
                  entries are preserved.
                </small>
              </label>
              <button className="button primary" disabled={busy}>
                Save business details
              </button>
              </fieldset>
            </form>
          </section>
        )}
      </div>
      {owner && (
        <>
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">PEOPLE YOU TRUST</p>
                <h2>Your team</h2>
                <p>
                  Staff can record sales and expenses. Owners manage access,
                  connections, corrections and cash closing.
                </p>
              </div>
              <button
                className="button primary"
                onClick={() => {
                  setError("");
                  setDialog("team");
                }}
              >
                <Plus size={17} />
                Add member
              </button>
            </div>
            <div className="team-list">
              {users.map((user) => (
                <div key={user.id}>
                  <span className="team-avatar">
                    <Users size={18} />
                  </span>
                  <div>
                    <strong>{user.displayName}</strong>
                    <small>
                      {user.username} · {user.role}
                      {user.disabled ? " · Access disabled" : ""}
                    </small>
                  </div>
                  <button
                    className="button secondary"
                    onClick={() => {
                      setError("");
                      setDialog({ type: "member", user });
                    }}
                  >
                    Manage
                  </button>
                </div>
              ))}
            </div>
          </section>
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">RECOVERY & CONTINUITY</p>
                <h2>A safe copy of your book.</h2>
                <p>
                  Download both workspaces, receipts, accounts and connection
                  settings in one encrypted backup.
                </p>
              </div>
              <button
                className="button primary"
                onClick={() => {
                  setError("");
                  setDialog("backup");
                }}
              >
                <ArrowDownToLine size={17} />
                Create backup
              </button>
            </div>
            <div className="readiness-grid">
              <div>
                <span className="status-badge success">Access protected</span>
                <p>Individual accounts and owner permissions are enabled.</p>
              </div>
              <div>
                <span
                  className={`status-badge ${ops?.hosted ? "success" : "warning"}`}
                >
                  {ops?.hosted ? "HTTPS address configured" : "Local workspace"}
                </span>
                <p>
                  {ops?.hosted
                    ? "Ready for access through your configured HTTPS host."
                    : "Phone access needs the supplied deployment package and an HTTPS address."}
                </p>
              </div>
              <div>
                <span
                  className={`status-badge ${ops?.connected ? "success" : "warning"}`}
                >
                  {ops?.connected ? "Store connected" : "Store setup pending"}
                </span>
                <p>
                  {ops?.backgroundError ||
                    (ops?.lastBackgroundSync
                      ? `Last server refresh: ${new Date(ops.lastBackgroundSync).toLocaleString()}`
                      : "Add store keys in Connections when you are ready.")}
                </p>
              </div>
            </div>
            <p className="panel-note">
              Browser backups support books up to 128 MB. Save copies outside
              this server. Restore uses the supplied command and a new data
              directory. Keep the passphrase separate; it cannot be recovered.
            </p>
          </section>
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Activity trail</h2>
                <p>The latest 100 account and operational events.</p>
              </div>
            </div>
            <div className="audit-list">
              {events.map((event, i) => (
                <div key={event.id || i}>
                  <span>
                    <strong>
                      {(event.action || "").replaceAll(".", " · ")}
                    </strong>
                    <small>
                      {event.actorName ||
                        event.actor ||
                        event.actorId ||
                        "System"}
                      {event.workspace ? ` / ${event.workspace}` : ""}
                    </small>
                  </span>
                  <time>
                    {new Date(
                      event.createdAt || event.created_at,
                    ).toLocaleString()}
                  </time>
                </div>
              ))}
              {!events.length && <p>No account activity yet.</p>}
            </div>
          </section>
        </>
      )}
      {dialog && (
        <Dialog
          title={
            dialog === "team"
              ? "Add a team member"
              : member
                ? "Manage team access"
                : dialog === "backup"
                  ? "Create an encrypted backup"
                  : "Change your password"
          }
          eyebrow="WORKSPACE SETTINGS"
          pending={busy}
          onClose={() => !busy && setDialog(null)}
        >
          <form onSubmit={submit}>
            <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
            {(dialog === "team" || member) && (
              <>
                <label className="field">
                  Name
                  <input
                    name="displayName"
                    defaultValue={member?.displayName}
                    required
                    maxLength={80}
                  />
                </label>
                {!member && (
                  <label className="field">
                    Username
                    <input
                      name="username"
                      required
                      minLength={3}
                      maxLength={64}
                      autoCapitalize="none"
                      autoComplete="off"
                    />
                  </label>
                )}
                <label className="field">
                  Role
                  <select name="role" defaultValue={member?.role || "staff"}>
                    <option value="staff">Staff</option>
                    <option value="cashier">Cashier · sales and cash</option>
                    <option value="bookkeeper">Bookkeeper · ledger and reports</option>
                    <option value="warehouse">Warehouse · inventory</option>
                    <option value="owner">Owner</option>
                  </select>
                </label>
                <label className="field">
                  {member ? "New password (optional)" : "Password"}
                  <input
                    name="password"
                    type="password"
                    required={!member}
                    minLength={15}
                    maxLength={128}
                    autoComplete="new-password"
                  />
                  <small>
                    At least 15 characters. Share privately with this person.
                  </small>
                </label>
                {member && (
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      name="disabled"
                      defaultChecked={member.disabled}
                    />
                    Disable access and revoke their sessions
                  </label>
                )}
              </>
            )}
            {dialog === "password" && (
              <>
                <label className="field">
                  Current password
                  <input
                    name="current"
                    type="password"
                    required
                    autoComplete="current-password"
                  />
                </label>
                <label className="field">
                  New password
                  <input
                    name="password"
                    type="password"
                    required
                    minLength={15}
                    maxLength={128}
                    autoComplete="new-password"
                  />
                </label>
                <label className="field">
                  Repeat new password
                  <input
                    name="confirm"
                    type="password"
                    required
                    minLength={15}
                    maxLength={128}
                    autoComplete="new-password"
                  />
                </label>
              </>
            )}
            {dialog === "backup" && (
              <>
                <p className="form-hint">
                  Use a separate backup passphrase. The file includes private
                  financial data and saved connection credentials.
                </p>
                <label className="field">
                  Backup passphrase
                  <input
                    name="passphrase"
                    type="password"
                    required
                    minLength={15}
                    maxLength={128}
                    autoComplete="new-password"
                  />
                </label>
                <label className="field">
                  Repeat passphrase
                  <input
                    name="confirm"
                    type="password"
                    required
                    minLength={15}
                    maxLength={128}
                    autoComplete="new-password"
                  />
                </label>
                <p className="form-hint">
                  Save this passphrase separately before downloading. Without
                  it, the backup cannot be restored.
                </p>
              </>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-footer">
              <button
                className="button secondary"
                type="button"
                onClick={() => setDialog(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button className="button primary" disabled={busy}>
                <Check size={17} />
                {busy
                  ? "Saving…"
                  : dialog === "backup"
                    ? "Download backup"
                    : "Save"}
              </button>
            </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  );
}
