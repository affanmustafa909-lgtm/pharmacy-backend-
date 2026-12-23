import 'dotenv/config'
import nodemailer from 'nodemailer'

const mailer = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
})

export function sendEmail(to: string, subject: string, text: string) {
  mailer
    .sendMail({ from: process.env.GMAIL_USER, to, subject, text })
    .then(() => console.log('Email bhej di'))
    .catch((error) => console.error('Email fail:', error.message))
}
