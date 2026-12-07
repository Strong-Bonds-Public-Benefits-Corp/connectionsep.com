'use strict';

/* mailer.js — order email via Resend (Tony, Dec 6, 2026).
 *
 * Seller notification + buyer confirmation on every paid order.
 * Same transport as the Vault mailer: Resend over HTTPS
 * (POST https://api.resend.com/emails, Bearer RESEND_API_KEY).
 * Render's free tier blocks outbound SMTP (ports 25/465/587) but
 * HTTPS (443) is not blocked, so Resend is the transport that
 * works here.
 *
 * Config (Render environment):
 *   RESEND_API_KEY  — the Resend key (same key the Vault service
 *     already uses; copy the value, do not create a second key).
 *   ORDER_MAIL_FROM — verified sender, e.g. the address the Vault
 *     already sends from.
 *   ORDER_NOTIFY_TO — comma-separated seller addresses
 *     (Tony + Marylou's business inboxes).
 *
 * Fail-closed on config, never fail the order: sendMail resolves
 * { sent: false, reason } when mail is not configured or Resend
 * rejects the send. The caller records the outcome on the order
 * (mail.seller / mail.buyer) so a missed notification is visible
 * in the admin list instead of silent. An order NEVER fails
 * because mail is down.
 */
async function sendMail({ to, subject, text }) {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.ORDER_MAIL_FROM || '').trim();
  if (!apiKey || !from) {
    return { sent: false, reason: 'mail_not_configured' };
  }
  if (!to || (Array.isArray(to) && to.length === 0)) {
    return { sent: false, reason: 'no_recipient' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to, subject, text }),
    });
    if (!res.ok) {
      return { sent: false, reason: `resend_${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: 'network_error' };
  }
}

module.exports = { sendMail };
