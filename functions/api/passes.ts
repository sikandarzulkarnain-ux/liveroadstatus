import { queryLivePasses, type LiveEnv } from '../lib/livePasses';

export async function onRequestGet(context: { request: Request; env: LiveEnv }) {
  try {
    const url = new URL(context.request.url);
    const params = url.searchParams;

    const result = await queryLivePasses(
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
      context.env || {}
    );

    if ('error' in result) {
      return new Response(JSON.stringify({ success: false, error: result.error }), {
        status: result.status || 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    return new Response(JSON.stringify({ success: true, ...result }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=300',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err?.message || 'Unable to fetch live pass telemetry.',
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      }
    );
  }
}
