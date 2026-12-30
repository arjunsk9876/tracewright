// What both support agents search, and how their answers are checked.
// The tools only return local text, so reruns are safe.
import { tool } from '../src/index.js';

const docs = `Acme help center

Getting started: create a workspace, invite your team, connect a calendar.
Plans: the Free plan is $0. The Pro plan is $24 per user each month. The Team plan is $58 per user each month.
Refunds: we refund unused time within 30 days of a charge.
Security: data is encrypted at rest. Single sign-on is available on the Team plan.
Exports: download everything as CSV from Settings, then Data.
Mobile: the iOS and Android apps work offline and sync when you reconnect.
Integrations: Slack, Google Calendar, Outlook and Zapier.
Support hours: Monday to Friday, 9:00 to 17:00 Central European Time.
`;
const news = `Acme blog

March: our new office has a garden. April: we sponsored a local bike race.
May: meet Robin, who runs our design team. June: how we name our meeting rooms.
July: ten tips for better stand-ups. August: our summer reading list.
`;
const reviews = `Customer reviews

"Setup took five minutes." "Great calendar sync." "The app feels quick."
"Support answered the same day." "I wish there were more themes."
`;

export const searchDocs = tool('search_docs', async (_topic) => docs);
export const searchNews = tool('search_news', async (_topic) => news);
export const fetchReviews = tool('fetch_reviews', async (_topic) => reviews);

export const inputs = ['How much is Pro for one person?', 'Which plan has single sign-on, and what does it cost?'];

/** Build the agent around any `ask(prompt)` that returns the model's text. */
export const supportAgent = (ask) => async (question) => {
  const topic = await ask(`Name the topic of this support question in one or two words.\n\n${question}`);
  const found = [await searchDocs(topic), await searchNews(topic), await fetchReviews(topic)];
  return ask(`Answer the question in one sentence, using only the sources.\n\nQuestion: ${question}\n\n${found.join('\n\n')}`);
};

export const pass = (answer, question) =>
  question.includes('Pro') ? answer.includes('$24') : answer.includes('Team') && answer.includes('$58');
