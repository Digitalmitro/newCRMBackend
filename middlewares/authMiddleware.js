// backend/middleware/authMiddleware.js
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Admin = require("../models/Admin");
const Client = require("../models/Client");

/**
 * Resolves the type of authenticated identity behind a userId.
 * Returns one of: "user" (employee), "admin", "client", or null.
 */
const resolveUserType = async (userId) => {
  if (!userId) return null;
  const user = await User.findById(userId).lean();
  if (user) {
    if (user.isDeleted) return "deleted";
    return "user";
  }
  const admin = await Admin.findById(userId).lean();
  if (admin) return "admin";
  const client = await Client.findById(userId).lean();
  if (client) return "client";
  return null;
};

/**
 * Whether the identity behind a token still exists: "active", "deactivated"
 * (soft-deleted employee) or "missing" (deleted admin/client).
 */
const getAccountStatus = async (userId) => {
  const employee = await User.findById(userId).select("isDeleted").lean();
  if (employee) return employee.isDeleted ? "deactivated" : "active";
  if (await Admin.exists({ _id: userId })) return "active";
  if (await Client.exists({ _id: userId })) return "active";
  return "missing";
};

const authenticate = (invalidTokenStatus) => (req, res, next) => {
  const token = req.header("Authorization")?.split(" ")[1];
  if (!token) return res.status(401).json({ message: "Unauthorized" });
  jwt.verify(token, process.env.JWT_SECRET, async (err, user) => {
    if (err) {
      return res.status(invalidTokenStatus).json({
        message: invalidTokenStatus === 401 ? "Unauthorized" : "Forbidden",
      });
    }

    // Reject tokens of accounts that were deactivated or deleted, so existing
    // JWTs become useless immediately.
    try {
      if (user?.userId) {
        const status = await getAccountStatus(user.userId);
        if (status !== "active") {
          return res.status(401).json({
            message:
              status === "deactivated"
                ? "Account has been deactivated."
                : "This account no longer exists.",
          });
        }
      }
    } catch (lookupError) {
      // If the lookup itself fails we fall through to allow the request rather
      // than locking out every signed-in user on a transient DB hiccup.
      console.error("authMiddleware lookup failed:", lookupError?.message);
    }

    req.user = user;
    next();
  });
};

exports.authMiddleware = authenticate(403);
// Same check, but an invalid/expired token gets 401 instead of the 403 that
// existing clients of the other routes may rely on.
exports.authMiddleware401 = authenticate(401);
exports.getAccountStatus = getAccountStatus;

exports.resolveUserType = resolveUserType;
