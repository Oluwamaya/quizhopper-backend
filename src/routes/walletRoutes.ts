import { Router } from 'express';
import {
  getWithdrawalConfig,
  getNigerianBanks,
  resolveUserBankAccount,
  requestTransactionPinOtp,
  setTransactionPin,
  saveUserBankAccount,
  deleteUserBankAccount,
  initiateWithdrawal,
  getMyWithdrawals
} from '../controllers/withdrawalController';
import { protect } from '../middlewares/authMiddleware';
import { authLimiter, paystackLimiter } from '../middlewares/rateLimiters';

const router = Router();

router.use(protect);

router.get('/withdraw/config', getWithdrawalConfig);
router.get('/banks', getNigerianBanks);
router.post('/resolve-account', paystackLimiter, resolveUserBankAccount);

router.post('/pin/request-otp', authLimiter, requestTransactionPinOtp);
router.post('/pin/set', authLimiter, setTransactionPin);

router.post('/bank-accounts', paystackLimiter, saveUserBankAccount);
router.delete('/bank-accounts/:accountNumber', deleteUserBankAccount);

router.post('/withdraw', paystackLimiter, initiateWithdrawal);
router.get('/withdrawals', getMyWithdrawals);

export default router;
