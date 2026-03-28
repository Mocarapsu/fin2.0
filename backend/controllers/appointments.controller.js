// controllers/appointments.controller.js
const { v4: uuidv4 } = require('uuid');
const db = require('../db');

// Inicializamos Stripe con tu llave secreta de prueba
const stripe = require('stripe')('sk_test_51TEVsvKSE4aN9rZshuZRXrymaTV65Y0QmJqDcq3zcUoX0sWrTDhu9Aos94hoEgbjhrUE92Hde09ZErrXJu2kBdIm00C2ilGbKS'); 

// ==========================================
// 1. OBTENER CATÁLOGO DE SERVICIOS
// ==========================================
const getServices = async (req, res) => {
    try {
        const [services] = await db.query('SELECT * FROM services ORDER BY price ASC');
        res.status(200).json(services);
    } catch (error) {
        console.error('Error al obtener servicios:', error);
        res.status(500).json({ error: 'Error al cargar los servicios.' });
    }
};

// ==========================================
// 2. OBTENER LISTA DE BARBEROS DISPONIBLES
// ==========================================
const getBarbers = async (req, res) => {
    try {
        const [barbers] = await db.query(
            `SELECT 
                u.id,
                u.first_name,
                u.last_name,
                u.username,
                bp.specialty,
                bp.rating,
                bp.is_active
             FROM users u
             JOIN roles r ON u.role_id = r.id
             JOIN barber_profiles bp ON u.id = bp.user_id
             WHERE r.name = 'barbero' AND bp.is_active = true
             ORDER BY bp.rating DESC, u.first_name ASC`
        );

        res.status(200).json(barbers);
    } catch (error) {
        console.error('Error al obtener barberos:', error);
        res.status(500).json({ error: 'Error al cargar los barberos.' });
    }
};

// ==========================================
// 3. OBTENER DISPONIBILIDAD DE UN BARBERO
// ==========================================
const getBarberAvailability = async (req, res) => {
    try {
        const { barberId, date, serviceId } = req.query;

        if (!barberId || !date || !serviceId) {
            return res.status(400).json({ error: 'Faltan parámetros (barberId, date, serviceId).' });
        }

        const [year, month, day] = date.split('-');
        const dateObj = new Date(year, month - 1, day);
        const dayOfWeek = dateObj.getDay();

        const [schedule] = await db.query(
            'SELECT start_time, end_time FROM barber_schedules WHERE barber_id = ? AND day_of_week = ?',
            [barberId, dayOfWeek]
        );

        if (schedule.length === 0) {
            return res.status(200).json({ 
                message: 'El barbero no trabaja este día.', 
                availableSlots: [],
                isWorkingDay: false 
            });
        }

        const [breaks] = await db.query(
            'SELECT start_time, end_time FROM barber_breaks WHERE barber_id = ? AND day_of_week = ?',
            [barberId, dayOfWeek]
        );

        const [appointments] = await db.query(
            `SELECT a.appointment_datetime, s.duration_minutes 
             FROM appointments a 
             JOIN services s ON a.service_id = s.id 
             WHERE a.barber_id = ? AND DATE(a.appointment_datetime) = ? AND a.status IN ('pendiente', 'pagado_pendiente')`,
            [barberId, date]
        );

        const [serviceInfo] = await db.query('SELECT duration_minutes FROM services WHERE id = ?', [serviceId]);
        if (serviceInfo.length === 0) {
            return res.status(404).json({ error: 'Servicio no encontrado.' });
        }
        const serviceDuration = serviceInfo[0].duration_minutes;

        const availableSlots = generateTimeSlots(
            schedule[0].start_time,
            schedule[0].end_time,
            breaks,
            appointments,
            serviceDuration,
            date
        );

        res.status(200).json({
            isWorkingDay: true,
            workHours: schedule[0],
            breaks: breaks,
            bookedAppointments: appointments.length,
            requestedServiceDuration: serviceDuration,
            availableSlots: availableSlots
        });

    } catch (error) {
        console.error('Error calculando disponibilidad:', error);
        res.status(500).json({ error: 'Error al calcular disponibilidad.' });
    }
};

// ==========================================
// 4. CREAR LA RESERVA Y GENERAR PAGO AUTOMÁTICO (STRIPE)
// ==========================================
const createAppointment = async (req, res) => {
    try {
        const clientId = req.user.id || req.user.userId; 
        
        const { barberId, serviceId, appointmentDatetime, paymentMethod } = req.body;

        if (!barberId || !serviceId || !appointmentDatetime || !paymentMethod) {
            return res.status(400).json({ error: 'Faltan datos para agendar la cita.' });
        }

        const validMethods = ['efectivo', 'tarjeta', 'transferencia'];
        if (!validMethods.includes(paymentMethod)) {
            return res.status(400).json({ error: 'Método de pago inválido. Usa: efectivo, tarjeta o transferencia.' });
        }

        const appointmentId = uuidv4();
        const initialStatus = 'pendiente'; 

        // 1. Guardar la cita en la base de datos
        await db.query(
            `INSERT INTO appointments (id, client_id, barber_id, service_id, appointment_datetime, payment_method, status) 
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [appointmentId, clientId, barberId, serviceId, appointmentDatetime, paymentMethod, initialStatus]
        );

        if (paymentMethod === 'efectivo' || paymentMethod === 'transferencia') {
            return res.status(201).json({
                message: `Cita agendada con éxito. Pago pendiente por ${paymentMethod}.`,
                appointmentId: appointmentId
            });
        }

        // 2. Obtener datos del servicio y usuario para Stripe
        const [services] = await db.query('SELECT name, price FROM services WHERE id = ?', [serviceId]);
        const [users] = await db.query('SELECT email FROM users WHERE id = ?', [clientId]);
        
        const service = services[0];
        const user = users[0];
        
        // Stripe también cobra en centavos
        const priceInCents = Math.round(parseFloat(service.price) * 100);

        // 3. Crear la sesión de pago (Checkout Session) en Stripe
        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            customer_email: user.email, 
            line_items: [
                {
                    price_data: {
                        currency: 'mxn',
                        product_data: {
                            name: `Cita: ${service.name} en El Burguer`,
                            description: `Cita agendada para el ${appointmentDatetime.replace('T', ' a las ')}`,
                        },
                        unit_amount: priceInCents,
                    },
                    quantity: 1,
                },
            ],
            mode: 'payment',
            success_url: `http://localhost:5173/client/appointments?payment=success`,
            cancel_url: `http://localhost:5173/client?payment=cancelled`,
            metadata: {
                appointment_id: appointmentId.toString()
            }
        });

        res.status(201).json({
            message: 'Cita agendada. Redirigiendo a Stripe...',
            appointmentId: appointmentId,
            paymentLink: session.url 
        });

    } catch (error) {
        console.error('Error al agendar cita con Stripe:', error);
        res.status(500).json({ error: 'Error interno al intentar generar el pago.' });
    }
};

// ==========================================
// 5. OBTENER CALENDARIO CON FLUJO DE TRABAJO (Con fix de zona horaria)
// ==========================================
const getCalendarWithWorkload = async (req, res) => {
    try {
        const { barberId, month, year } = req.query;
        
        if (!month || !year) {
            return res.status(400).json({ error: 'Se requiere mes y año.' });
        }

        const monthStr = month.toString().padStart(2, '0');
        const startDate = `${year}-${monthStr}-01`;
        const daysInMonth = new Date(year, month, 0).getDate();
        const endDate = `${year}-${monthStr}-${daysInMonth.toString().padStart(2, '0')}`;

        let barberFilter = '';
        let params = [startDate, endDate];
        
        if (barberId) {
            barberFilter = 'AND barber_id = ?';
            params = [startDate, endDate, barberId];
        }

        const [appointmentsByDay] = await db.query(
            `SELECT 
                DATE(appointment_datetime) as date,
                COUNT(*) as total_appointments,
                COUNT(CASE WHEN status = 'completado' THEN 1 END) as completed,
                COUNT(CASE WHEN status IN ('pendiente', 'pagado_pendiente') THEN 1 END) as pending,
                COUNT(CASE WHEN status = 'cancelado' THEN 1 END) as cancelled
             FROM appointments 
             WHERE DATE(appointment_datetime) BETWEEN ? AND ? ${barberFilter}
             GROUP BY DATE(appointment_datetime)
             ORDER BY date`,
            params
        );

        const [barberSchedules] = await db.query(
            `SELECT 
                barber_id,
                day_of_week,
                TIMESTAMPDIFF(MINUTE, start_time, end_time) as available_minutes
             FROM barber_schedules`
        );

        const calendarData = [];

        for (let i = 1; i <= daysInMonth; i++) {
            const dateStr = `${year}-${monthStr}-${i.toString().padStart(2, '0')}`;
            
            // Forzamos la hora a mediodía para que JavaScript no nos cambie de día por el UTC
            const dateObj = new Date(`${dateStr}T12:00:00`); 
            const dayOfWeek = dateObj.getDay();
            
            const dayData = appointmentsByDay.find(d => d.date === dateStr);
            
            let dailyCapacity = 0;
            if (barberId) {
                const schedule = barberSchedules.find(s => s.barber_id === barberId && s.day_of_week === dayOfWeek);
                if (schedule) {
                    dailyCapacity = Math.floor(schedule.available_minutes / 30); 
                }
            } else {
                const daySchedules = barberSchedules.filter(s => s.day_of_week === dayOfWeek);
                dailyCapacity = daySchedules.reduce((sum, s) => sum + Math.floor(s.available_minutes / 30), 0);
            }

            const totalAppointments = dayData ? dayData.total_appointments : 0;
            const occupancyRate = dailyCapacity > 0 ? (totalAppointments / dailyCapacity * 100).toFixed(1) : 0;
            
            let occupancyLevel = 'low';
            if (occupancyRate >= 80) occupancyLevel = 'high';
            else if (occupancyRate >= 40) occupancyLevel = 'medium';

            calendarData.push({
                date: dateStr,
                dayOfWeek,
                totalAppointments,
                pending: dayData ? dayData.pending : 0,
                completed: dayData ? dayData.completed : 0,
                cancelled: dayData ? dayData.cancelled : 0,
                dailyCapacity,
                occupancyRate: parseFloat(occupancyRate),
                occupancyLevel,
                availableSlots: Math.max(0, dailyCapacity - totalAppointments)
            });
        }

        res.status(200).json({
            month: parseInt(month),
            year: parseInt(year),
            totalDays: daysInMonth,
            calendar: calendarData
        });

    } catch (error) {
        console.error('Error en getCalendarWithWorkload:', error);
        res.status(500).json({ error: 'Error al cargar el calendario.' });
    }
};

// ==========================================
// 6. OBTENER MIS CITAS (Cliente)
// ==========================================
const getMyAppointments = async (req, res) => {
    try {
        const clientId = req.user.userId || req.user.id;
        const { status, page = 1, limit = 10 } = req.query;

        let statusFilter = '';
        let params = [clientId];
        
        if (status) {
            statusFilter = 'AND a.status = ?';
            params.push(status);
        }

        const offset = (page - 1) * limit;

        const [appointments] = await db.query(
            `SELECT 
                a.id,
                a.appointment_datetime,
                a.status,
                a.payment_method,
                a.created_at,
                u.first_name AS barber_name,
                u.last_name AS barber_lastname,
                s.name AS service_name,
                s.price,
                s.duration_minutes
             FROM appointments a
             JOIN users u ON a.barber_id = u.id
             JOIN services s ON a.service_id = s.id
             WHERE a.client_id = ? ${statusFilter}
             ORDER BY a.appointment_datetime DESC
             LIMIT ? OFFSET ?`,
            [...params, parseInt(limit), parseInt(offset)]
        );

        const [totalCount] = await db.query(
            `SELECT COUNT(*) as count FROM appointments WHERE client_id = ? ${statusFilter}`,
            params
        );

        res.status(200).json({
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: totalCount[0].count,
                totalPages: Math.ceil(totalCount[0].count / limit)
            },
            appointments
        });

    } catch (error) {
        console.error('Error en getMyAppointments:', error);
        res.status(500).json({ error: 'Error al cargar las citas.' });
    }
};

// ==========================================
// 7. CANCELAR CITA (Cliente)
// ==========================================
const cancelAppointment = async (req, res) => {
    try {
        const clientId = req.user.userId || req.user.id;
        const { appointmentId } = req.params;

        const [appointments] = await db.query(
            `SELECT id, status, appointment_datetime FROM appointments 
             WHERE id = ? AND client_id = ?`,
            [appointmentId, clientId]
        );

        if (appointments.length === 0) {
            return res.status(404).json({ error: 'Cita no encontrada.' });
        }

        const appointment = appointments[0];

        if (['completado', 'cancelado'].includes(appointment.status)) {
            return res.status(400).json({ error: 'No se puede cancelar esta cita.' });
        }

        const appointmentTime = new Date(appointment.appointment_datetime);
        const now = new Date();
        const hoursDiff = (appointmentTime - now) / (1000 * 60 * 60);

        if (hoursDiff < 2) {
            return res.status(400).json({ 
                error: 'Las citas solo pueden cancelarse con al menos 2 horas de anticipación.' 
            });
        }

        await db.query(
            'UPDATE appointments SET status = ? WHERE id = ?',
            ['cancelado', appointmentId]
        );

        res.status(200).json({ message: 'Cita cancelada exitosamente.' });

    } catch (error) {
        console.error('Error en cancelAppointment:', error);
        res.status(500).json({ error: 'Error al cancelar la cita.' });
    }
};

// ==========================================
// FUNCIONES AUXILIARES
// ==========================================
function generateTimeSlots(startTime, endTime, breaks, appointments, serviceDuration, date) {
    const slots = [];
    const slotDuration = 30; 
    
    const startMinutes = timeToMinutes(startTime);
    const endMinutes = timeToMinutes(endTime);
    
    const breakRanges = breaks.map(b => ({
        start: timeToMinutes(b.start_time),
        end: timeToMinutes(b.end_time)
    }));
    
    const appointmentRanges = appointments.map(a => {
        const dateTime = new Date(a.appointment_datetime);
        const start = dateTime.getHours() * 60 + dateTime.getMinutes();
        return {
            start: start,
            end: start + a.duration_minutes
        };
    });
    
    for (let minutes = startMinutes; minutes + serviceDuration <= endMinutes; minutes += slotDuration) {
        const slotEnd = minutes + serviceDuration;
        
        const inBreak = breakRanges.some(b => 
            (minutes >= b.start && minutes < b.end) || 
            (slotEnd > b.start && slotEnd <= b.end) ||
            (minutes <= b.start && slotEnd >= b.end)
        );
        
        const inAppointment = appointmentRanges.some(a => 
            (minutes >= a.start && minutes < a.end) || 
            (slotEnd > a.start && slotEnd <= a.end) ||
            (minutes <= a.start && slotEnd >= a.end)
        );
        
        if (!inBreak && !inAppointment) {
            slots.push(minutesToTime(minutes));
        }
    }
    
    return slots;
}

function timeToMinutes(timeStr) {
    const [hours, minutes] = timeStr.split(':').map(Number);
    return hours * 60 + minutes;
}

function minutesToTime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`;
}

// 👇 ¡AQUÍ ESTÁ LA MAGIA PARA QUE LAS RUTAS NO CHILLEN!
module.exports = {
    getServices,
    getBarbers,
    getBarberAvailability,
    createAppointment,
    getCalendarWithWorkload,
    getMyAppointments,
    cancelAppointment
};