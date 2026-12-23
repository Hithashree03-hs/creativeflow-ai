import { useState, type FormEvent } from "react";
import { AlertCircle, Eye, EyeOff, Loader2, Lock, Sparkles } from "lucide-react";

interface LoginScreenProps {
  onLogin: (username: string, password: string) => Promise<boolean>;
  isSubmitting: boolean;
  errorMessage: string | null;
  onNavigateToLogin?: () => void;
}

export function LoginScreen({
  onLogin,
  isSubmitting,
  errorMessage,
  onNavigateToLogin,
}: LoginScreenProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? errorMessage;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;
    const trimmedUsername = username.trim();
    if (!trimmedUsername || !password) {
      setLocalError("Please enter both your evaluator username and password.");
      return;
    }
    setLocalError(null);
    await onLogin(trimmedUsername, password);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 py-8 text-zinc-100">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800/90 bg-zinc-900/75 p-6 shadow-2xl shadow-black/60 backdrop-blur-xl sm:p-8">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 via-indigo-500 to-cyan-500 shadow-lg shadow-violet-950/50">
              <Sparkles className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-zinc-50">CreativeFlow AI</h1>
              <p className="text-xs text-zinc-400">Private Evaluator Studio Sign In</p>
            </div>
          </div>

          <nav aria-label="Authentication navigation" className="shrink-0">
            <a
              href="/login"
              aria-current="page"
              onClick={(event) => {
                if (onNavigateToLogin) {
                  event.preventDefault();
                  onNavigateToLogin();
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/25"
            >
              <Lock className="h-3 w-3" />
              Sign In
            </a>
          </nav>
        </div>

        <p className="mt-4 text-xs leading-relaxed text-zinc-400">
          Sign in with your assigned GoStudio evaluator credentials to access Live Mode,
          Demo Mode, private conversation history, and protected asset downloads.
        </p>

        {displayedError ? (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{displayedError}</span>
          </div>
        ) : null}

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="login-username"
              className="block text-xs font-medium text-zinc-300"
            >
              Evaluator Username
            </label>
            <input
              id="login-username"
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              disabled={isSubmitting}
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (localError) setLocalError(null);
              }}
              placeholder="e.g. evaluator1"
              className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-950/90 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-violet-500 focus:outline-none disabled:opacity-60"
            />
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="block text-xs font-medium text-zinc-300"
            >
              Password
            </label>
            <div className="relative mt-1.5">
              <input
                id="login-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                required
                disabled={isSubmitting}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder="Enter your password"
                className="w-full rounded-xl border border-zinc-800 bg-zinc-950/90 py-2.5 pl-3.5 pr-10 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-violet-500 focus:outline-none disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-medium text-white shadow-md shadow-violet-950/40 transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Signing in...
              </>
            ) : (
              <>
                <Lock className="h-4 w-4" />
                Sign In to Studio
              </>
            )}
          </button>
        </form>

        <p className="mt-5 border-t border-zinc-800/80 pt-4 text-[11px] text-zinc-500">
          Public signup is disabled. Each evaluator account maintains isolated conversation history,
          rate limits, and daily live-generation quotas.
        </p>
      </div>
    </div>
  );
}
