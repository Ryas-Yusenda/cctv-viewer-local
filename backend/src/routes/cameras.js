import { Router } from 'express';
import { z } from 'zod';
import { cameraService } from '../services/cameraService.js';
import { streamService } from '../services/streamService.js';
import { asyncRoute } from '../middleware/errorHandler.js';

const router = Router();
const cameraFields = {
  name: z.string().trim().min(1).max(100),
  rtspUrl: z.string().trim().min(1).max(2048),
  username: z.string().max(255).optional(),
  password: z.string().max(255).optional()
};
const createSchema = z.object(cameraFields).strict();
const updateSchema = z.object({
  ...cameraFields,
  clearCredentials: z.boolean().optional()
}).partial().strict().refine((value) => Object.keys(value).length > 0, 'At least one field is required.');
const testSchema = z.object({
  rtspUrl: cameraFields.rtspUrl,
  username: cameraFields.username,
  password: cameraFields.password
}).strict();
const idSchema = z.coerce.number().int().positive();

function parseId(req) {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw Object.assign(new Error('Camera not found.'), { status: 404 });
  return parsed.data;
}

function publicCamera(camera) {
  if (!camera) return null;
  return {
    id: camera.id,
    name: camera.name,
    rtspUrl: camera.rtspUrl,
    credentialsConfigured: camera.credentialsConfigured,
    createdAt: camera.createdAt,
    updatedAt: camera.updatedAt
  };
}

router.get('/', (_req, res) => {
  res.json({ success: true, data: cameraService.list().map(publicCamera) });
});

router.post('/', asyncRoute(async (req, res) => {
  const parsed = createSchema.parse(req.body);
  const camera = await cameraService.create(parsed);
  await streamService.upsert(camera);
  res.status(201).json({ success: true, data: publicCamera(camera) });
}));

router.post('/test', asyncRoute(async (req, res) => {
  const parsed = testSchema.parse(req.body);
  const result = await streamService.test(parsed);
  res.json({ success: true, data: result });
}));

router.get('/:id/status', asyncRoute(async (req, res) => {
  const id = parseId(req);
  const status = await streamService.getStatus(id);
  if (!status) throw Object.assign(new Error('Camera not found.'), { status: 404 });
  res.json({ success: true, data: status });
}));

router.get('/:id', (req, res) => {
  const camera = cameraService.get(parseId(req));
  if (!camera) return res.status(404).json({ success: false, error: 'Camera not found.' });
  return res.json({ success: true, data: publicCamera(camera) });
});

router.put('/:id', asyncRoute(async (req, res) => {
  const id = parseId(req);
  const parsed = updateSchema.parse(req.body);
  const camera = await cameraService.update(id, parsed);
  if (!camera) throw Object.assign(new Error('Camera not found.'), { status: 404 });
  await streamService.upsert(camera, true);
  res.json({ success: true, data: publicCamera(camera) });
}));

router.delete('/:id', asyncRoute(async (req, res) => {
  const id = parseId(req);
  if (!cameraService.get(id)) throw Object.assign(new Error('Camera not found.'), { status: 404 });
  await streamService.remove(id);
  cameraService.delete(id);
  res.json({ success: true, data: { id } });
}));

export { publicCamera };
export default router;
