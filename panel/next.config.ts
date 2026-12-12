// Next.js configuration (docs/phase-1-g.md §2, §9). server.ts wraps the request handler and runs the
// regular production build; the port is a build value only for the server actions origin list.
import path from 'node:path';
import type { NextConfig } from 'next';

const ROOT = path.resolve(process.cwd(), '..');
const PORT = process.env.OTTIS_PANEL_PORT ?? '4784';
if (!/^[0-9]{4,5}$/.test(PORT)) throw new Error('OTTIS_PANEL_PORT must be a port number');

const nextConfig: NextConfig = {
  turbopack: { root: ROOT },
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  reactStrictMode: true,
  devIndicators: false,
  images: { unoptimized: true },
  // next dev: the panel's host may load the dev resources (production ignores this).
  allowedDevOrigins: ['ottis-panel.localhost'],
  // Loaded by Node at run time, not bundled: the same copies server.ts uses.
  serverExternalPackages: ['mongodb', 'better-auth', '@better-auth/api-key', 'ajv', 'ws'],
  experimental: {
    serverActions: {
      // The panel's only host (lib/server/http-guard.ts, PANEL_HOST).
      allowedOrigins: [`ottis-panel.localhost:${PORT}`],
      bodySizeLimit: '64kb',
    },
  },
};

export default nextConfig;
