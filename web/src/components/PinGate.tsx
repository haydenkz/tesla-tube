import { useState } from "react";
import { Delete, Lock, ShieldCheck } from "lucide-react";
import { api } from "../api/client";

interface PinGateProps {
  onAuthenticated: () => void;
}

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"];

export function PinGate({ onAuthenticated }: PinGateProps) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleKey = (key: string) => {
    setError(null);
    if (key === "C") {
      setPin("");
    } else if (key === "⌫") {
      setPin((p) => p.slice(0, -1));
    } else if (pin.length < 12) {
      setPin((p) => p + key);
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!pin || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.login(pin);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid PIN");
      setPin("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center bg-[#090a0d] p-6">
      <div className="w-full max-w-sm rounded-3xl bg-[#111318] border border-white/[0.08] p-7 shadow-2xl">
        <div className="flex flex-col items-center gap-2 mb-6">
          <div className="w-12 h-12 rounded-2xl bg-red-600/15 text-red-400 flex items-center justify-center">
            <Lock className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">Enter PIN</h1>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="h-13 rounded-2xl bg-black/50 border border-white/[0.07] flex items-center justify-center gap-3 mb-4 px-4">
            {pin.length === 0 ? (
              <span className="text-zinc-600 text-xs tracking-[0.25em] uppercase">Passcode</span>
            ) : (
              Array.from({ length: pin.length }).map((_, idx) => (
                <span key={idx} className="w-3 h-3 rounded-full bg-red-500" />
              ))
            )}
          </div>

          {error && (
            <div className="mb-4 rounded-xl bg-red-500/10 border border-red-500/25 px-4 py-2 text-center text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="grid grid-cols-3 gap-2.5 mb-5">
            {DIGITS.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => handleKey(d)}
                className="h-15 rounded-2xl bg-white/[0.06] hover:bg-white/[0.11] active:scale-95 transition text-xl font-medium flex items-center justify-center"
              >
                {d === "⌫" ? <Delete className="w-5 h-5 text-zinc-300" /> : d}
              </button>
            ))}
          </div>

          <button
            type="submit"
            disabled={!pin || submitting}
            className="w-full h-13 rounded-full bg-red-600 hover:bg-red-500 disabled:bg-white/[0.06] disabled:text-zinc-500 font-semibold text-base transition flex items-center justify-center gap-2"
          >
            <ShieldCheck className="w-5 h-5" />
            {submitting ? "Unlocking..." : "Unlock"}
          </button>
        </form>
      </div>
    </div>
  );
}
