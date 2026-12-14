import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { useConfig } from '../config/ConfigContext';

export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const cfg = useConfig();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // FR-9.9: "Forgot password?" shows the reset command. It sends nothing —
  // there is no email reset; the script talks to the cluster via kubectl exec.
  const [showResetHelp, setShowResetHelp] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await login(username, password);
      navigate('/overview');
    } catch (err) {
      setError(err.response?.data?.message ?? 'Invalid credentials');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-gray-950 flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="text-4xl mb-3">🏙</div>
          <h1 className="text-2xl font-bold text-white">{cfg.company.short} Ops</h1>
          <p className="text-gray-500 text-sm mt-1">Operations Dashboard</p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="bg-gray-900 rounded-xl p-6 border border-gray-800 space-y-4"
        >
          <div>
            <label className="block text-xs text-gray-400 mb-1 uppercase tracking-wide">
              Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoComplete="username"
              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500/30"
              placeholder="Username"
            />
          </div>

          <div>
            <label className="block text-xs text-gray-400 mb-1 uppercase tracking-wide">
              Password
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500/30"
              placeholder="Password"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setShowResetHelp((v) => !v)}
              className="text-xs text-gray-500 hover:text-cyan-400 transition-colors"
            >
              Forgot password?
            </button>
          </div>

          {showResetHelp && (
            <div className="text-xs text-gray-400 bg-gray-800/60 border border-gray-700 rounded-lg px-3 py-2.5 space-y-1.5">
              <p>There is no email reset. From the repo root, run:</p>
              <code className="block text-cyan-300 font-mono">scripts/reset-admin-password.sh</code>
              <p className="text-gray-500">
                It sets a new admin password through the cluster (kubectl exec — never through the
                gateway) and prints it once. Pass <code className="text-gray-400">--password &lt;value&gt;</code> to choose one.
              </p>
            </div>
          )}

          {error && (
            <p className="text-rose-400 text-sm bg-rose-400/10 border border-rose-400/20 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold rounded-lg py-2.5 text-sm transition-colors"
          >
            {loading ? 'Signing in…' : 'Sign In'}
          </button>
        </form>

        {cfg.demo_hints && (
          <p className="text-center text-xs text-gray-600 mt-4">
            {cfg.demo_hints}
          </p>
        )}
      </div>
    </div>
  );
}
