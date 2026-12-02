import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { familyBoard, setFamilyGoal } from '../lib/board.js';

// The family board (Home → Familie / Family): this week only, every account shown on it; the admin sets the family goal.
export function familyRoutes(ctx) {
  const { db } = ctx;
  const r = Router();

  // ?view=spelling: the same board computed from spelling only; without it (or with any other value) the course board.
  r.get('/family', requireAuth(db), (req, res) => {
    const view = req.query.view === 'spelling' ? 'spelling' : 'course';
    res.json(familyBoard(db, { viewerId: req.user.id, view }));
  });

  // body { goal }: the family's XP target per week (50–10,000)
  r.put('/admin/family', requireAuth(db), requireAdmin, (req, res) => {
    const out = setFamilyGoal(db, req.body?.goal, req.user.username);
    if (out.error) return res.status(400).json({ error: out.error });
    req.log?.info({ goal: out.goal, by: req.user.username }, 'family goal set');
    return res.json(familyBoard(db, { viewerId: req.user.id }));
  });

  return r;
}
