import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/',
  plugins: [
    react(),
    {
      name: 'api-subscribe-middleware',
      configureServer(server) {
        server.middlewares.use('/api/passes', async (req, res, next) => {
          if (req.method !== 'GET') return next();
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const params = url.searchParams;
            const mod = await server.ssrLoadModule('/functions/lib/livePasses.ts');
            const result = await mod.queryLivePasses(
              {
                slug: params.get('slug') || undefined,
                slugs: params.get('slugs') || undefined,
                q: params.get('q') || undefined,
                status: params.get('status') || undefined,
                country: params.get('country') || undefined,
                region: params.get('region') || undefined,
                limit: params.get('limit') ? Number(params.get('limit')) : undefined,
                includeAlerts: params.get('alerts') !== '0',
              },
              { WSDOT_API_ACCESS_CODE: process.env.WSDOT_API_ACCESS_CODE || '' }
            );
            res.statusCode = 'error' in result ? (result.status || 404) : 200;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=60');
            res.end(JSON.stringify('error' in result ? { success: false, error: result.error } : { success: true, ...result }));
          } catch (err: any) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ success: false, error: err?.message || 'Dev live passes error' }));
          }
        });
        server.middlewares.use('/api/subscribe', (req, res, next) => {
          if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
              try {
                const data = JSON.parse(body || '{}');
                if (!data.email || !data.email.includes('@')) {
                  res.statusCode = 400;
                  res.setHeader('Content-Type', 'application/json');
                  res.end(JSON.stringify({ success: false, error: 'A valid email address is required.' }));
                  return;
                }
                if (!data.consent) {
                  res.statusCode = 400;
                  res.setHeader('Content-Type', 'application/json');
                  res.end(JSON.stringify({ success: false, error: 'Consent to privacy policy is required.' }));
                  return;
                }
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: true, message: 'Subscribed successfully. Confirmation email sent.' }));
              } catch(e) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: false, error: 'Invalid request payload.' }));
              }
            });
            return;
          }
          next();
        });
      }
    }
  ],
  server: {
    port: 5173,
    host: true,
    watch: {
      ignored: ['**/docs/**', '**/.agents/**', '**/node_modules/**']
    }
  },
  build: {
    target: 'esnext',
    minify: 'esbuild',
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('leaflet')) {
              return 'vendor-leaflet';
            }
            if (id.includes('@supabase')) {
              return 'vendor-supabase';
            }
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (id.includes('react') || id.includes('react-dom') || id.includes('react-router-dom')) {
              return 'vendor-react';
            }
            return 'vendor-misc';
          }
        }
      }
    },
    chunkSizeWarningLimit: 600
  }
});
