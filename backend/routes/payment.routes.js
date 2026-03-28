// routes/payment.routes.js
const express = require('express');
const router = express.Router();

const paymentController = require('../controllers/payment.controller');

// ==========================================
// RUTAS DE PAGO (Webhook de Stripe)
// ==========================================

// OJO: Esta ruta NO lleva 'verifyToken' porque el que nos visita es Stripe, no un usuario logueado.
router.post('/webhook', paymentController.stripeWebhook);

module.exports = router;