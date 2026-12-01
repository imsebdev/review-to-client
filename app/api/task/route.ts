import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { correctedMessage } from '../../../lib/sprakkoll';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: NextRequest) {
  const CLICKUP_API_KEY = process.env.CLICKUP_API_KEY;

  if (!CLICKUP_API_KEY) {
    return new NextResponse('Server not configured', { status: 500 });
  }

  const { searchParams } = new URL(request.url);
  const taskId = searchParams.get('taskId');

  if (!taskId) {
    return new NextResponse('Missing taskId', { status: 400 });
  }

  try {
    const response = await fetch(
      `https://api.clickup.com/api/v2/task/${taskId}?include_subtasks=false`,
      {
        headers: {
          Authorization: CLICKUP_API_KEY,
          'Content-Type': 'application/json',
        },
      }
    );

    if (!response.ok) {
      return new NextResponse(`ClickUp error: ${response.statusText}`, {
        status: response.status,
      });
    }

    const task = await response.json();

    // Extract custom fields we care about
    const customFields = task.custom_fields || [];

    const getField = (names: string[]) => {
      // First try to find a match WITH a value
      const field = customFields.find((f: any) => {
        const hasName = names.some(n => f.name?.toLowerCase().includes(n.toLowerCase()));
        const hasValue = f.value !== null && f.value !== undefined && f.value !== '';
        return hasName && hasValue;
      });
      if (field) return field.value ?? '';
      return '';
    };

    // Pull message and company name from custom fields
    const messageRaw  = getField(['message to client', 'message to seller', 'meddelande']);
    // Språkkoll layer: the client sees the corrected message; the ClickUp field is never changed.
    const sprak = typeof messageRaw === 'string' && messageRaw.trim()
      ? await correctedMessage(messageRaw, { later: (p) => waitUntil(p) })
      : { text: messageRaw, fixed: false, source: 'empty' };
    const message = sprak.text;
    const companyName = getField(['company name', 'företagsnamn', 'företag', 'client name', 'kund']);

    // Debug: return all field names and values to help diagnose
    const allFields = customFields.map((f: any) => ({
      name: f.name,
      value: f.value ?? f.value_richtext ?? ''
    }));

    return NextResponse.json({
      taskId: task.id,
      taskName: task.name || '',
      message,
      companyName,
      messageSprakkoll: { fixed: sprak.fixed, source: sprak.source },
      debug_fields: allFields,
    }, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      }
    });

  } catch (error) {
    console.error('Task fetch error:', error);
    return new NextResponse('Failed to fetch task', { status: 500 });
  }
}
