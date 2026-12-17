import { NextResponse } from 'next/server';
import { rateLimit, tooManyRequests } from '@/lib/rateLimit';
import { getSupabase } from '@/lib/supabaseServer';

export const dynamic = 'force-dynamic';

/**
 * Called daily by Vercel Cron (see vercel.json). Supabase pauses free projects
 * after about a week without database activity, which takes login down.
 * If CRON_SECRET is set, only Vercel can call this.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const retryAfter = rateLimit(request, 'keep-alive', 5, 10 * 60_000);
  if (retryAfter !== null) return tooManyRequests(retryAfter);

  try {
    const { error } = await getSupabase().from('profiles').select('id').limit(1);
    if (error) throw new Error(error.message);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Keep-alive query failed:', error);
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
