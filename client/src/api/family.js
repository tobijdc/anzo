import { api } from './client.js';

// The family board (this week) and, for the admin, its goal. `view: 'spelling'` asks for the spelling-only board.
export const getFamily = (view = 'course') => api(view === 'spelling' ? '/family?view=spelling' : '/family');
export const setFamilyGoal = (goal) => api('/admin/family', { method: 'PUT', body: { goal } });
