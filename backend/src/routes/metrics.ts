import { Router } from 'express';
import { authenticate, requireAdmin } from '../core';
import { metricsHandler } from '../middleware/apm';

const router = Router();

// Metrics expose traffic volume and route names, so they are not public.
router.get('/metrics', authenticate, requireAdmin, metricsHandler);

export default router;
