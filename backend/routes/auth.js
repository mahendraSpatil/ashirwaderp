import { Router } from 'express';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { hashPassword, verifyPassword, signToken } from '../utils/auth.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

// Demo fallback user for running without a database. Remove once DB is available.
const DEMO_EMAIL = 'demo@medichain.com';
const DEMO_PASSWORD = 'medichain123';
const DEMO_FULLNAME = 'Demo User';
const DEMO_ROLE = 'Admin';
const demoUser = {
  _id: '000000000000000000000000',
  fullName: DEMO_FULLNAME,
  email: DEMO_EMAIL,
  role: DEMO_ROLE,
  isActive: true,
  passwordHash: hashPassword(DEMO_PASSWORD),
  avatarInitials: getInitials(DEMO_FULLNAME),
};

// In-memory store to support signup/signin without MongoDB
const memoryUsers = new Map();
let memoryIdCounter = 1;
function createMemoryUser({ fullName, email, passwordHash, role, avatarInitials }) {
  const id = `mem_${Date.now().toString(16)}_${memoryIdCounter++}`;
  const user = {
    _id: id,
    fullName,
    email: String(email).toLowerCase(),
    passwordHash,
    role,
    avatarInitials: avatarInitials || getInitials(fullName),
    isActive: true,
  };
  memoryUsers.set(user.email, user);
  memoryUsers.set(user._id, user);
  return user;
}

// register demo user in memory store
memoryUsers.set(demoUser.email, demoUser);
memoryUsers.set(demoUser._id, demoUser);

// The in-memory store (incl. the demo user) is only used when MongoDB is NOT connected,
// so the demo login can never act as a backdoor on a live database.
const dbReady = () => mongoose.connection.readyState === 1;

async function findUserByEmailSafe(email) {
  const key = String(email).trim().toLowerCase();
  if (!dbReady()) return memoryUsers.get(key) || null;
  return User.findOne({ email: key });
}

async function findUserByIdSafe(id) {
  if (!dbReady()) return memoryUsers.get(id) || null;
  if (!mongoose.isValidObjectId(id)) return null;
  return User.findById(id);
}

function getInitials(name) {
  const parts = String(name || '').trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return String(name || '').trim().slice(0, 2).toUpperCase() || 'U';
}

function roleToTitle(role) {
  const titles = {
    Doctor: 'Obstetrician',
    Nurse: 'Triage & Records',
    Pharmacist: 'Clinical Pharmacist',
    Admin: 'Data Manager',
  };
  return titles[role] || role;
}

function publicUser(user) {
  return {
    id: String(user._id),
    name: user.fullName,
    role: String(user.role || '').toLowerCase(),
    title: roleToTitle(user.role || ''),
    avatarInitials: user.avatarInitials || getInitials(user.fullName || ''),
    email: user.email,
  };
}

// POST /api/auth/signup
router.post('/signup', async (req, res) => {
  try {
    const { email, password, fullName, role } = req.body;
    if (!email || !password || !fullName || !role) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanFullName = String(fullName).trim();

    if (!cleanEmail || !cleanFullName || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    const validRoles = ['Doctor', 'Nurse', 'Pharmacist', 'Admin'];
    const normalizedRole = validRoles.find((r) => r.toLowerCase() === String(role).trim().toLowerCase());
    if (!normalizedRole) {
      return res.status(400).json({ error: `Role must be one of: ${validRoles.join(', ')}` });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // Admin accounts can only be created with the clinic's invite code (ADMIN_INVITE_CODE).
    if (normalizedRole === 'Admin') {
      const code = process.env.ADMIN_INVITE_CODE;
      if (!code || String(req.body.inviteCode || '') !== code) {
        return res.status(403).json({ error: 'A valid admin invite code is required to create an Admin account' });
      }
    }

    const existing = await findUserByEmailSafe(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    let user;
    const pwHash = hashPassword(password);
    if (!dbReady()) {
      user = createMemoryUser({
        fullName: cleanFullName,
        email: cleanEmail,
        passwordHash: pwHash,
        role: normalizedRole,
        avatarInitials: getInitials(cleanFullName),
      });
    } else try {
      user = await User.create({
        fullName: cleanFullName,
        email: cleanEmail,
        passwordHash: pwHash,
        role: normalizedRole,
        avatarInitials: getInitials(cleanFullName),
      });
    } catch (e) {
      if (e.code === 11000) {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }
      throw e;
    }

    const token = signToken({ userId: user._id.toString(), role: user.role, name: user.fullName });
    res.status(201).json({ token, user: publicUser(user) });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Signup failed' });
  }
});

// POST /api/auth/signin
router.post('/signin', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = await findUserByEmailSafe(cleanEmail);
    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (!user.passwordHash) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    let ok;
    try {
      ok = verifyPassword(password, user.passwordHash);
    } catch (e) {
      console.error('Password verification error:', e);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = signToken({ userId: String(user._id), role: user.role, name: user.fullName });
    res.json({ token, user: publicUser(user) });
  } catch (err) {
    console.error('Signin error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/auth/me — validate token and return current user
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await findUserByIdSafe(req.user.id);
    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'User not found' });
    }
    res.json({ user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
