/** Her built-in inner-time activities (each one is a built-in habit). */
export const ACTIVITIES = [
  'reflect',
  'people_threads',
  'voice_check',
  'connect_two_notes',
  'my_day',
  'own_question',
  'creative',
] as const;
/** A built-in inner-time activity. */
export type Activity = (typeof ACTIVITIES)[number];
