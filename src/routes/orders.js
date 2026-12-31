import db from '../config/db.js';
import { markDelivered, appeal } from '../services/replacementService.js';
import { Router } from 'express';
import * as c from '../controllers/orderController.js';
import { authenticate } from '../middleware/auth.js';
import { uploadReturnEvidence, withMulterErrors } from '../middleware/upload.js';
const r = Router();
r.use(authenticate);

r.get('/:orderId/replacement', async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT q.status AS request_status, q.rejection_reason, q.appeal_status, rp.id, rp.status, rp.return_awb, rp.forward_awb
         FROM order_cancel_request q LEFT JOIN replacement rp ON rp.request_id = q.id
        WHERE q.order_id = ? AND q.customer_id = ? AND q.resolution_type = 'Replace'
        ORDER BY q.id DESC LIMIT 1`, [req.params.orderId, req.user.id]);
    res.json(rows[0] || null);
  } catch (e) { res.status(500).json({ message: e.message }); }
});
r.post('/:orderId/replacement/appeal', async (req, res) => {
  try { res.json(await appeal(req.params.orderId, req.user.id, req.body.note)); }
  catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});
r.put('/:orderId/replacement/received', async (req, res) => {
  try {
    const [rows] = await db.query(`SELECT rp.id FROM replacement rp JOIN orders o ON o.id = rp.order_id
      WHERE o.id = ? AND o.customer_id = ?`, [req.params.orderId, req.user.id]);
    if (!rows.length) return res.status(404).json({ message: 'Replacement not found' });
    res.json(await markDelivered(rows[0].id));
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});
r.post('/place',        c.placeOrder);
r.get('/list',          c.listOrders);
r.put('/cancel',        c.cancelOrder);
r.put('/return',        withMulterErrors(uploadReturnEvidence), c.returnOrder);
r.get('/track/:orderId', c.trackOrder);
r.get('/:orderId',      c.getOrder);
r.put('/:orderId/status', c.updateOrderStatus);
export default r;