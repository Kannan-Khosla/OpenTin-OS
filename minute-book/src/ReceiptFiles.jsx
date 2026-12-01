import { useEffect, useState } from "react";
import { FileText, Paperclip } from "lucide-react";
import { api, workspace } from "./ledger.js";

export default function ReceiptFiles({ transactionId }) {
  const [files, setFiles] = useState([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api(`/expenses/${transactionId}/receipts`)
      .then((result) => {
        if (active) setFiles(result.receipts);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [transactionId]);
  async function upload(event) {
    const selectedWorkspace = workspace();
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      setError("Choose a receipt no larger than 4 MB.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(new Error("The file could not be read."));
        reader.readAsDataURL(file);
      });
      await api(
        `/expenses/${transactionId}/receipts`,
        { name: file.name, mime: file.type, base64 },
        selectedWorkspace,
      );
      setFiles(
        (
          await api(
            `/expenses/${transactionId}/receipts`,
            undefined,
            selectedWorkspace,
          )
        ).receipts,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="receipt-files">
      <div>
        <h3>Receipts</h3>
        <span className="subtle-pill">Private · {files.length}/5</span>
      </div>
      {files.map((file) => (
        <a
          key={file.id}
          href={`/api/receipts/${file.id}?workspace=${workspace()}`}
          download
        >
          <FileText size={18} />
          <span>
            {file.name}
            <small>{Math.ceil(file.size / 1024)} KB</small>
          </span>
        </a>
      ))}
      {files.length < 5 && (
        <label className="receipt-upload">
          <Paperclip size={17} />
          {busy ? "Saving receipt…" : "Attach a receipt"}
          <input
            type="file"
            aria-label="Attach expense receipt"
            accept="image/jpeg,image/png,application/pdf"
            disabled={busy}
            onChange={upload}
          />
        </label>
      )}
      <p className="form-hint">
        JPEG, PNG or PDF · up to 4 MB each. Files are available only after
        sign-in.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
