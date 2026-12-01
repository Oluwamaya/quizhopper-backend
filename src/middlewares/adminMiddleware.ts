import { Response, NextFunction } from 'express';
import { User } from '../models/User';
import { AuthRequest } from './authMiddleware';
import { sendServerError } from './errorHandler';

// Allows either a Jackpot Admin (`isAdmin`) OR a Super Admin (`isSuperAdmin`).
// Attaches `req.isAdmin` and `req.isSuperAdmin` so downstream handlers (like
// Jackpot room listing) can scope data cleanly.
export const adminProtect = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById(req.userId).select('isAdmin isSuperAdmin isCreator');
    if (!user || (!user.isAdmin && !user.isSuperAdmin)) {
      return res.status(403).json({ success: false, message: 'Access denied: Admin authorization required' });
    }
    req.isAdmin = Boolean(user.isAdmin || user.isSuperAdmin);
    req.isSuperAdmin = Boolean(user.isSuperAdmin);
    req.isCreator = Boolean(user.isCreator);
    next();
  } catch (error: any) {
    return sendServerError(res, error, 'adminProtect');
  }
};

// Allows Super Admin, Jackpot Admin, OR Content Creator (`isCreator`) to
// access the Prize/Jackpot Room creation & management desk (strictly scoped
// to their own rooms for Jackpot Admins and Content Creators).
export const prizeHostProtect = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById(req.userId).select('isAdmin isSuperAdmin isCreator');
    if (!user || (!user.isAdmin && !user.isSuperAdmin && !user.isCreator)) {
      return res.status(403).json({ success: false, message: 'Access denied: Admin or Content Creator role required' });
    }
    req.isAdmin = Boolean(user.isAdmin || user.isSuperAdmin);
    req.isSuperAdmin = Boolean(user.isSuperAdmin);
    req.isCreator = Boolean(user.isCreator);
    next();
  } catch (error: any) {
    return sendServerError(res, error, 'prizeHostProtect');
  }
};

// Restricts sensitive platform surfaces (analytics, user management, wallet
// ledgers, support tickets, rules/economy, broadcasts) strictly to Super Admin.
export const superAdminProtect = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById(req.userId).select('isAdmin isSuperAdmin');
    if (!user || !user.isSuperAdmin) {
      return res.status(403).json({ success: false, message: 'Access denied: Super Admin authorization required' });
    }
    req.isAdmin = true;
    req.isSuperAdmin = true;
    next();
  } catch (error: any) {
    return sendServerError(res, error, 'superAdminProtect');
  }
};
