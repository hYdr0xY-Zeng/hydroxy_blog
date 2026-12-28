export const prerender = false;

export function GET() {
  return new Response(null, { status: 301, headers: { Location: '/favicon.svg' } });
}
