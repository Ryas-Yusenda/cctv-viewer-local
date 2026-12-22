export function notFoundHandler(_req, res) {
  res.status(404).json({ success: false, error: 'Route not found.' });
}

export function errorHandler(error, _req, res, _next) {
  const status = error.type === 'entity.parse.failed'
    ? 400
    : error.name === 'ZodError'
    ? 400
    : Number.isInteger(error.status) && error.status >= 400 && error.status < 600
    ? error.status
    : 500;
  if (status === 500) console.error('Request failed:', error.message);
  res.status(status).json({
    success: false,
    error: status === 500
      ? 'An unexpected server error occurred.'
      : error.type === 'entity.parse.failed' ? 'Invalid JSON body.'
        : error.name === 'ZodError' ? 'Invalid request data.' : error.message
  });
}

export function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}
