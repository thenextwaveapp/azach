/**
 * Topship Locations Edge Function
 * Proxies Topship's location lookup endpoints so the Nigerian checkout can lock
 * the state and city fields to the exact values Topship accepts — otherwise a
 * spelling variation (e.g. "Ikeja" vs "IKEJA") makes the rate quote fail.
 *
 * The Topship API key is a server-side secret, so these lookups cannot be called
 * from the browser directly — they go through here.
 *
 * Body: { resource: 'states' | 'cities', countryCode?: string }   (countryCode defaults to NG)
 *   - states:  GET /get-states?countryCode=NG  -> [{ name, code, slug, pk, countryCode }]
 *   - cities:  GET /get-cities?countryCode=NG  -> [{ cityName, suburbName, postcode }] (country-wide; no state filter)
 * Returns the raw Topship payload under { data }.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface LocationsRequest {
  resource: 'states' | 'cities';
  countryCode?: string;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const { resource, countryCode = 'NG' }: LocationsRequest = await req.json();

    if (resource !== 'states' && resource !== 'cities') {
      return new Response(
        JSON.stringify({ error: "resource must be 'states' or 'cities'" }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
      );
    }

    const apiKey = Deno.env.get('TOPSHIP_API_KEY');
    if (!apiKey) {
      throw new Error('Topship API key not configured');
    }
    const apiUrl = Deno.env.get('TOPSHIP_API_URL') || 'https://topship-staging.africa/api';

    const path = resource === 'states' ? 'get-states' : 'get-cities';
    const url = `${apiUrl}/${path}?countryCode=${encodeURIComponent(countryCode)}`;

    const topshipResponse = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!topshipResponse.ok) {
      const errorText = await topshipResponse.text();
      console.error('Topship locations API error:', topshipResponse.status, errorText);
      throw new Error(`Topship API error: ${errorText}`);
    }

    const data = await topshipResponse.json();

    return new Response(
      JSON.stringify({ data }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Topship locations error:', error);
    return new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : 'Failed to fetch locations',
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 }
    );
  }
});
