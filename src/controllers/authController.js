import bcrypt from 'bcrypt'
import crypto from 'crypto'
import nodemailer from 'nodemailer'
import { StatusCodes } from 'http-status-codes'
import { OAuth2Client } from 'google-auth-library'

import User from '~/models/User'
import PendingRegistration from '~/models/PendingRegistration'
import PTProfile from '~/models/PTProfile'
import PTWallet from '~/models/PTWallet'

import { env } from '~/config/environment'
import { Roles } from '~/domain/enums'
import { genarateAccessToken, generateResetToken } from '~/utils/genarateTokens'
import { sendResetPasswordEmail } from '../utils/mailer'

/* =========================
   Helper: tạo dữ liệu cho PT
========================= */
const createPTArtifacts = async (user) => {
  const existedProfile = await PTProfile.findOne({ user: user._id })
  if (!existedProfile) {
    await PTProfile.create({
      user: user._id,
      deliveryModes: { atPtGym: true, atClient: false, atOtherGym: false },
      availableForNewClients: false,
      verified: false
    })
  }

  const existedWallet = await PTWallet.findOne({ pt: user._id })
  if (!existedWallet) {
    await PTWallet.create({
      pt: user._id,
      available: 0,
      pending: 0,
      totalEarned: 0,
      withdrawn: 0
    })
  }
}

/* =========================
   GOOGLE LOGIN
========================= */
const client = new OAuth2Client(env.GG_CLIENT_ID)

const loginWithGoogle = async (req, res) => {
  try {
    const { idToken } = req.body
    if (!idToken) {
      return res.status(StatusCodes.BAD_REQUEST).json({ message: 'Thiếu idToken' })
    }

    const ticket = await client.verifyIdToken({
      idToken,
      audience: env.GG_CLIENT_ID
    })
    const payload = ticket.getPayload()
    const { email, name, picture, sub } = payload

    let user = await User.findOne({ email })
    if (!user) {
      user = await User.create({
        email,
        name,
        avatar: picture,
        googleId: sub,
        role: Roles.STUDENT,
        isActive: true
      })
    }

    if (!user.isActive) {
      return res.status(StatusCodes.FORBIDDEN).json({ message: 'Tài khoản bị khóa' })
    }

    const jwtPayload = {
      _id: user._id,
      role: user.role,
      email: user.email,
      name: user.name,
      avatar: user.avatar
    }

    const accessToken = genarateAccessToken(jwtPayload)

    res.cookie('token', accessToken, {
      httpOnly: true,
      secure: env.IS_SERCURE_COOKIE,
      sameSite: env.COOKIE_SAMESITE || 'lax',
      maxAge: 24 * 60 * 60 * 1000
    })

    return res.json({ message: 'Google login successful', user: jwtPayload })
  } catch (err) {
    return res.status(500).json({ message: 'Google login failed', error: err.message })
  }
}

/* =========================
   REGISTER BY PHONE (DIRECT)
========================= */
const registerByPhone = async (req, res) => {
  try {
    const { phone, password, name, email } = req.body

    const existed = await User.findOne({ $or: [{ phone }, { email }] })
    if (existed) {
      return res.status(StatusCodes.CONFLICT).json({ message: 'Phone or email already exists' })
    }

    const hashedPassword = await bcrypt.hash(password, 10)

    const user = await User.create({
      phone,
      email,
      name,
      password: hashedPassword,
      role: Roles.STUDENT,
      isActive: true
    })

    return res.status(StatusCodes.CREATED).json({ message: 'Register success', userId: user._id })
  } catch (err) {
    return res.status(500).json({ message: 'Register failed', error: err.message })
  }
}

/* =========================
   LOGIN BY PHONE
========================= */
const login = async (req, res) => {
  const { phone, password } = req.body

  const user = await User.findOne({ phone })
  if (!user) {
    return res.status(StatusCodes.NOT_FOUND).json({ message: 'Số điện thoại chưa đăng ký' })
  }

  if (!user.isActive) {
    return res.status(StatusCodes.FORBIDDEN).json({ message: 'Tài khoản bị khóa' })
  }

  const isMatch = await bcrypt.compare(password, user.password)
  if (!isMatch) {
    return res.status(StatusCodes.UNAUTHORIZED).json({ message: 'Sai mật khẩu' })
  }

  const payload = {
    _id: user._id,
    role: user.role,
    phone: user.phone,
    name: user.name,
    avatar: user.avatar,
    email: user.email
  }

  const accessToken = genarateAccessToken(payload)

  res.cookie('token', accessToken, {
    httpOnly: true,
    secure: env.IS_SERCURE_COOKIE,
    sameSite: env.COOKIE_SAMESITE || 'lax',
    maxAge: 24 * 60 * 60 * 1000
  })

  return res.json({ message: 'Login successful' })
}

/* =========================
   LOGOUT
========================= */
const logout = (req, res) => {
  res.clearCookie('token', {
    httpOnly: true,
    sameSite: env.COOKIE_SAMESITE || 'lax',
    secure: env.IS_SERCURE_COOKIE
  })
  return res.json({ message: 'Logged out successfully' })
}

/* =========================
   FORGOT / RESET PASSWORD
========================= */
const forgotPassword = async (req, res) => {
  const { phone } = req.body
  const user = await User.findOne({ phone })
  if (!user || !user.email) {
    return res.status(404).json({ message: 'User not found' })
  }

  const { token, expires } = generateResetToken()
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

  user.resetPasswordToken = hashedToken
  user.resetTokenExpires = expires
  await user.save()

  const resetLink = `${env.CLIENT_URL}/reset-password/${token}`
  await sendResetPasswordEmail(user.email, user.name || 'bạn', resetLink)

  return res.json({ message: 'Reset link sent' })
}

const resetPassword = async (req, res) => {
  const { token } = req.params
  const { password, confirmPassword } = req.body

  if (!password || password !== confirmPassword) {
    return res.status(400).json({ message: 'Password invalid' })
  }

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex')
  const user = await User.findOne({
    resetPasswordToken: hashedToken,
    resetTokenExpires: { $gt: Date.now() }
  })

  if (!user) {
    return res.status(400).json({ message: 'Token invalid or expired' })
  }

  user.password = await bcrypt.hash(password, 10)
  user.resetPasswordToken = undefined
  user.resetTokenExpires = undefined
  await user.save()

  return res.json({ message: 'Password updated' })
}

/* =========================
   EXPORT
========================= */
export const authController = {
  registerByPhone,
  login,
  logout,
  forgotPassword,
  resetPassword,
  loginWithGoogle,
  registerByPhoneStart: async () => {},
  registerByPhoneConfirm: async () => {}
}
