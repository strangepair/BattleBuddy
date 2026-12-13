import { ApiConfig } from '../config';
import { getAuthToken } from './supabase';

// Detection is local and reversible. Only the current utterance is offered.
// An idea never toggles developer mode or gives the build worker a directive.
export function feedbackCandidate(text: string): string | null {
  const note = text.trim().replace(/\s+/g, ' ');
  if (!note || note.length > 1600 ||
      /\b(don['’]?t|do not|never|no need to)\s+(send|share|submit|report|pass|forward|file)\b|\b(keep (this|it) private|between us)\b/i.test(note)) return null;

  const explicit = /\b(product feedback|feature request|idea for (?:buddy|battle ?buddy|the app)|app feedback|bug report|feedback for (the )?(app|team|developers?|devs?|development)|(?:tell|send|share|pass|forward|give) (?:this |that |feedback |this feedback )?(?:to |with |along to )?(?:the |your )?(?:developers?|devs?|dev team|development team))\b/i;
  const suggestion = /\b(?:i wish|it would (?:be (?:nice|great|better|helpful|cool)|help)|it['’]d be (?:nice|great|better|helpful|cool)|i['’]d (?:like|love) it) (?:it |if |when )?(?:you|buddy|battle ?buddy|the app|this app)\b|\b(?:buddy|battle ?buddy|the app|this app|you) (?:should|could|needs? to|would be better if|would be more helpful if) (?:let|show|ask|remember|stop|add|support|allow|offer|change|track|remind|notice|suggest|learn|wait|give|have|know|check)\b/i;
  const defect = /\b(?:app|screen|button|voice mode|microphone|dashboard|timer|menu|buddy)\b.*\b(?:broken|crash(?:es|ed|ing)?|freez(?:es|ing)|froze|stuck|doesn['’]?t work|won['’]?t open|keeps repeating)\b/i;
  const explore = /\b(?:can we|let['’]?s|we should) (?:explore|discuss|talk about|try|look at) (?:how (?:you|buddy|the app) (?:could|can|might)|improving|adding|changing)\b/i;
  return explicit.test(note) || suggestion.test(note) || defect.test(note) || explore.test(note) ? note : null;
}

export async function shareFeedback(userId: string, clientKey: string, note: string) {
  const token = await getAuthToken();
  if (!token) throw new Error('Sign in to share this note.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(ApiConfig.CHAT_URL + '/companion/feedback', {
      method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ userId, clientKey, note }),
    });
    if (response.status === 409) return 'previous';
    if (!response.ok || !(await response.json()).id) throw new Error('Unconfirmed');
    return 'sent';
  } finally {
    clearTimeout(timer);
  }
}
