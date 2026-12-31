import db from '../config/db.js';

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

async function inTransaction(work) {
  const c = await db.getConnection();
  try {
    await c.beginTransaction();
    const result = await work(c);
    await c.commit();
    return result;
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    c.release();
  }
}

// variant_id 0 means the product has no variants.
const stockRow = (r) => (Number(r.variant_id) > 0
  ? ['product_variant', r.variant_id] : ['product', r.product_id]);

async function pendingRequest(c, requestId, sellerId, appeal = false) {
  const [rows] = await c.query('SELECT * FROM order_cancel_request WHERE id = ? FOR UPDATE', [requestId]);
  const req = rows[0];
  if (!req || req.resolution_type !== 'Replace') throw fail('Replacement request not found', 404);
  if (String(req.seller_id) !== String(sellerId)) throw fail('Not your request', 403);
  if (appeal ? req.appeal_status !== 'PENDING' : req.status !== 'Pending') throw fail(`Request is already ${req.status}`);
  return req;
}

const notify = (c, customerId, title, message) => c.query(
  'INSERT INTO customer_notification (customer_id, title, message, type) VALUES (?,?,?,?)',
  [customerId, title, message, 'CANCEL_REQUEST']);

export const approve = (requestId, sellerId, appeal = false) => inTransaction(async (c) => {
  const req = await pendingRequest(c, requestId, sellerId, appeal);
  if (appeal) await c.query("UPDATE order_cancel_request SET appeal_status = 'APPROVED' WHERE id = ?", [req.id]);
  const [[order]] = await c.query('SELECT * FROM orders WHERE id = ?', [req.order_id]);
  const [table, id] = stockRow(order);

  // Reserve 1 unit only if one is free; a single statement, so no overselling.
  const [reserved] = await c.query(
    `UPDATE ${table} SET reserved_stock = reserved_stock + 1
      WHERE id = ? AND stock_quantity - reserved_stock >= 1`, [id]);

  if (!reserved.affectedRows) {
    // COD has no payment to return to, and a Replace request holds no bank/UPI details.
    if (String(order.payment_method).toUpperCase() !== 'ONLINE') {
      throw fail('Out of stock. COD order: customer bank/UPI details are needed before a refund.');
    }
    await c.query("UPDATE order_cancel_request SET resolution_type = 'Refund', status = 'Approved' WHERE id = ?", [req.id]);
    await c.query("UPDATE orders SET resolution_type = 'Refund', order_status = 'Refund Approved' WHERE id = ?", [order.id]);
    await notify(c, req.customer_id, 'Refund instead of replacement',
      `Order ${order.order_number}: the item is out of stock, so your refund has been queued.`);
    return { message: 'Out of stock: refund queued for admin', outcome: 'REFUND' };
  }

  await c.query('INSERT INTO replacement (order_id, request_id, product_id, variant_id) VALUES (?,?,?,?)',
    [order.id, req.id, order.product_id, order.variant_id]);
  await c.query("UPDATE order_cancel_request SET status = 'Approved' WHERE id = ?", [req.id]);
  await c.query("UPDATE orders SET order_status = 'Replacement Approved' WHERE id = ?", [order.id]);
  await notify(c, req.customer_id, 'Replacement approved',
    `Order ${order.order_number}: we will ship the new item after the old one is picked up.`);
  return { message: 'Replacement approved', outcome: 'REPLACE' };
});

export const reject = (requestId, sellerId, reason) => inTransaction(async (c) => {
  const req = await pendingRequest(c, requestId, sellerId);
  const why = String(reason || '').trim().slice(0, 500) || 'No reason given';
  await c.query("UPDATE order_cancel_request SET status = 'Rejected', rejection_reason = ?, rejected_at = now() WHERE id = ?", [why, req.id]);
  await c.query("UPDATE orders SET order_status = 'Delivered' WHERE id = ?", [req.order_id]);
  await notify(c, req.customer_id, 'Replacement rejected', `Reason: ${why}`);
  return { message: 'Replacement rejected' };
});

// Forward-only moves: the new item cannot ship before the old one is picked up.
const step = (from, to, column) => (id, awb = null) => inTransaction(async (c) => {
  const [rows] = await c.query('SELECT * FROM replacement WHERE id = ? FOR UPDATE', [id]);
  const r = rows[0];
  if (!r || r.status !== from) throw fail(`Replacement must be ${from}`);
  await c.query(`UPDATE replacement SET status = ?, ${column} = now() WHERE id = ?`, [to, id]);
  if (to === 'SHIPPED') {
    const [table, stockId] = stockRow(r);
    await c.query(`UPDATE ${table} SET stock_quantity = stock_quantity - 1,
      reserved_stock = reserved_stock - 1 WHERE id = ?`, [stockId]);
    await c.query('UPDATE replacement SET forward_awb = ? WHERE id = ?', [awb, id]);
  }
  const [[o]] = await c.query('SELECT customer_id, order_number FROM orders WHERE id = ?', [r.order_id]);
  if (to === 'DELIVERED') await c.query("UPDATE orders SET order_status = 'Delivered' WHERE id = ?", [r.order_id]);
  await notify(c, o.customer_id, 'Replacement update', `Order ${o.order_number}: ${to.replace('_', ' ').toLowerCase()}.`);
  return { status: to };
});

export const markPickedUp  = step('APPROVED', 'PICKED_UP', 'picked_up_at');
export const markShipped   = step('PICKED_UP', 'SHIPPED', 'shipped_at');
export const markDelivered = step('SHIPPED', 'DELIVERED', 'delivered_at');

// Run on a schedule: flags unanswered requests for admin.
export const escalateOverdue = async () => {
  const [meta] = await db.query(
    `UPDATE order_cancel_request SET escalated_at = now()
      WHERE resolution_type = 'Replace' AND status = 'Pending'
        AND respond_by < now() AND escalated_at IS NULL`);
  return meta.affectedRows;
};

// Seller checks the returned item. Anything but OK opens a dispute for admin.
export const inspect = (id, sellerId, condition, note) => inTransaction(async (c) => {
  if (!['OK', 'DAMAGED', 'WRONG_ITEM'].includes(condition)) throw fail('Invalid condition', 400);
  const [rows] = await c.query(
    `SELECT r.* FROM replacement r JOIN orders o ON o.id = r.order_id
      WHERE r.id = ? AND o.seller_id = ? FOR UPDATE OF r`, [id, sellerId]);
  const r = rows[0];
  if (!r) throw fail('Replacement not found', 404);
  if (r.status === 'APPROVED' || r.item_condition) throw fail('Item not picked up yet, or already checked');
  await c.query(
    `UPDATE replacement SET item_condition = ?, condition_note = ?, inspected_at = now(),
       dispute_status = ? WHERE id = ?`,
    [condition, String(note || '').slice(0, 500), condition === 'OK' ? null : 'OPEN', id]);
  return { condition, disputed: condition !== 'OK' };
});

// One appeal per rejection, within 48 hours.
export const appeal = async (orderId, customerId, note) => {
  const text = String(note || '').trim().slice(0, 500);
  if (!text) throw fail('Please explain why you are appealing', 400);
  const [meta] = await db.query(
    `UPDATE order_cancel_request SET appeal_status = 'PENDING', appeal_note = ?
      WHERE order_id = ? AND customer_id = ? AND resolution_type = 'Replace' AND status = 'Rejected'
        AND appeal_status IS NULL AND rejected_at > now() - interval '48 hours'`,
    [text, orderId, customerId]);
  if (!meta.affectedRows) throw fail('Appeal not available: already used, or 48 hours have passed');
  return { message: 'Appeal sent to admin' };
};

export const upholdRejection = async (requestId) => {
  const [meta] = await db.query(
    "UPDATE order_cancel_request SET appeal_status = 'UPHELD' WHERE id = ? AND appeal_status = 'PENDING'", [requestId]);
  if (!meta.affectedRows) throw fail('No open appeal');
  return { message: 'Rejection upheld' };
};
