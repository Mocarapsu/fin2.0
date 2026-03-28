// controllers/payment.controller.js
const db = require('../db');

const stripeWebhook = async (req, res) => {
    try {
        const event = req.body;

        // Stripe nos avisa de muchas cosas, pero solo nos importa cuando ya se cobró el billete
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object;
            
            // Sacamos el ID de la cita que escondimos antes de mandarlos a pagar
            const appointmentId = session.metadata ? session.metadata.appointment_id : null;

            if (appointmentId) {
                // Actualizamos la base de datos mágicamente
                await db.query(
                    'UPDATE appointments SET status = ? WHERE id = ?',
                    ['pagado_pendiente', appointmentId]
                );
                console.log(`✅ ¡Éxito con Stripe! Cita ${appointmentId} pagada y actualizada a 'pagado_pendiente'.`);
            }
        }

        // Siempre hay que decirle a Stripe "recibido, gracias" con un 200 OK
        res.status(200).json({ received: true });

    } catch (error) {
        console.error('❌ Error atrapando el Webhook de Stripe:', error);
        res.status(400).send(`Webhook Error: ${error.message}`);
    }
};

module.exports = { stripeWebhook };