import type { AzimuthAiServices } from '@common/schema';
import { NOT_COVERED_MESSAGE } from './prompt';
import type { ReplyLanguage } from './language';

type HandoffConfig = AzimuthAiServices['handoff'];

const NOT_COVERED_MESSAGES: Record<ReplyLanguage, string> = {
  en: NOT_COVERED_MESSAGE,
  he: 'מצטער, הנושא הזה לא מכוסה בתיעוד של פורטל המפתחים של MapColonies, ולכן אין לי תשובה אמינה. אפשר לנסח את השאלה מחדש, למשל בציון השירות שאתה עובד איתו (Raster, DEM, 3D, vector, OpenStreetMap).',
};

/** What the user reads when the docs don't cover the question: the answer of the not-covered sentinel and of a question below the relevance floor. */
function notCoveredMessage(language: ReplyLanguage): string {
  return NOT_COVERED_MESSAGES[language];
}

const REFUSED_MESSAGES: Record<ReplyLanguage, string> = {
  en: 'Sorry, I can only help with MapColonies services and the MapColonies developer portal, so I cannot answer this question.',
  he: 'מצטער, אני יכול לעזור רק בנושאים של שירותי MapColonies ושל פורטל המפתחים של MapColonies, ולכן אין לי תשובה לשאלה הזו.',
};

/** What the user reads for a question outside MapColonies services and the portal. */
function refusedMessage(language: ReplyLanguage): string {
  return REFUSED_MESSAGES[language];
}

/**
 * What the user reads when they need a person, built from `services.handoff`: the contact name, then the channel and the URL when they
 * are configured. The contact comes from configuration only, never from the model or from the question.
 */
function handoffMessage(handoff: HandoffConfig, language: ReplyLanguage): string {
  const { contactName, channel, contactUrl } = handoff;
  if (language === 'he') {
    const where = [channel !== undefined ? ` בערוץ ${channel}` : '', contactUrl !== undefined ? ` (${contactUrl})` : ''].join('');
    return (
      'אי אפשר לטפל בזה מתוך התיעוד: זה דורש אדם, למשל בקשה לאישורי גישה אמיתיים, כתובות או הרשאות, בעיה בחשבון או בהרשאות, או חשד לתקלה בשירות. ' +
      `יש לפנות אל ${contactName}${where}.`
    );
  }
  const where = [channel !== undefined ? ` in ${channel}` : '', contactUrl !== undefined ? ` (${contactUrl})` : ''].join('');
  return (
    'The docs cannot sort this out: it needs a person, for example real credentials, endpoints or access, an account or permission problem, ' +
    `or a suspected outage. Please contact ${contactName}${where}.`
  );
}

export { notCoveredMessage, refusedMessage, handoffMessage };
export type { HandoffConfig };
