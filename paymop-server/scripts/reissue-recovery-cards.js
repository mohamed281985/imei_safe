import path from 'path';
import process from 'node:process';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { reissueRecoveryCardImage } from '../utils/qrCardUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey);
const PAGE_SIZE = 100;
const applyChanges = process.argv.includes('--apply');
let offset = 0;
let scanned = 0;
let succeeded = 0;
let failed = 0;

while (true) {
  const { data: phones, error } = await supabase
    .from('registered_phones')
    .select('id, qr_token, device_code, qr_card_url')
    .not('qr_token', 'is', null)
    .not('device_code', 'is', null)
    .not('qr_card_url', 'is', null)
    .order('id', { ascending: true })
    .range(offset, offset + PAGE_SIZE - 1);

  if (error) throw error;

  const page = phones || [];
  scanned += page.length;

  if (applyChanges) {
    for (const phone of page) {
      try {
        await reissueRecoveryCardImage(supabase, phone);
        succeeded += 1;
      } catch (reissueError) {
        failed += 1;
        console.error(`[reissueRecoveryCards] failed for phone ${phone.id}:`, reissueError.message);
      }
    }
  }

  if (page.length < PAGE_SIZE) break;
  offset += PAGE_SIZE;
}

if (applyChanges) {
  console.log(`[reissueRecoveryCards] scanned ${scanned}; reissued ${succeeded}; failed ${failed}.`);
  if (failed > 0) process.exitCode = 1;
} else {
  console.log(`[reissueRecoveryCards] dry run: ${scanned} existing card(s) found. No changes made.`);
  console.log('Run with --apply to replace their stored images while preserving QR tokens.');
}
