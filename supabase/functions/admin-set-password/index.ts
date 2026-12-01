// Supabase Edge Function: admin-set-password
//
// Lets an Admin set a new password directly for an existing user from the
// Admin Control Center — no email required. Used in place of the "send
// password reset email" flow, since project email delivery (Gmail SMTP) is
// unreliable.
//
// Deploy: paste this file's contents into Supabase Dashboard > Edge Functions
// > New Function (name it "admin-set-password"). SUPABASE_URL, SUPABASE_ANON_KEY
// and SUPABASE_SERVICE_ROLE_KEY are injected automatically by the platform —
// no manual secrets needed.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EMERGENCY_ADMIN_EMAILS = ['it@apd-india.org', 'shaikazeem@apd-india.org'];

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status: number) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
}

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders });
    }

    try {
        const authHeader = req.headers.get('Authorization');
        if (!authHeader) {
            return json({ error: 'Missing Authorization header' }, 401);
        }

        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
        const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

        // Scoped to the caller's own JWT — only used to figure out who is calling.
        const callerClient = createClient(supabaseUrl, anonKey, {
            global: { headers: { Authorization: authHeader } },
        });

        const { data: { user: caller }, error: callerError } = await callerClient.auth.getUser();
        if (callerError || !caller) {
            return json({ error: 'Invalid session.' }, 401);
        }

        // Service-role client for privileged operations (bypasses RLS).
        const adminClient = createClient(supabaseUrl, serviceRoleKey);

        const { data: callerProfile } = await adminClient
            .from('profiles')
            .select('role')
            .eq('id', caller.id)
            .single();

        const isEmergencyAdmin = EMERGENCY_ADMIN_EMAILS.includes((caller.email || '').toLowerCase().trim());
        if (callerProfile?.role !== 'Admin' && !isEmergencyAdmin) {
            return json({ error: 'Only Admins can set passwords.' }, 403);
        }

        const body = await req.json().catch(() => ({}));
        const userId = body.user_id;
        const password = body.password || '';

        if (!userId) {
            return json({ error: 'user_id is required.' }, 400);
        }
        if (password.length < 8) {
            return json({ error: 'Password must be at least 8 characters.' }, 400);
        }

        const { error: updateError } = await adminClient.auth.admin.updateUserById(userId, { password });

        if (updateError) {
            return json({ error: updateError.message }, 400);
        }

        return json({ success: true }, 200);
    } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Unexpected error' }, 500);
    }
});
