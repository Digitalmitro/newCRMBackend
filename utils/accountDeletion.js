const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const Admin = require("../models/Admin");
const Client = require("../models/Client");
const Channel = require("../models/Channels");
const ChannelInvite = require("../models/ChannelInvite");
const ChannelMessage = require("../models/ChannelMessage");
const ChannelTask = require("../models/ChannelTask");
const DirectMessage = require("../models/DirectMessage");
const Notification = require("../models/Notifications");
const Notes = require("../models/Notes");
const CallBack = require("../models/CallBack");
const Sale = require("../models/Sale");
const Transfer = require("../models/Transfer");
const { parseCloudinaryUrl, deleteFromCloudinary } = require("./fileUpload");

/**
 * Self-service account deletion (DELETE /mobile/account).
 *
 * What is erased and what is kept must match the public policy in
 * public/legal/delete-account.html. Update both together.
 *
 * Kept on purpose: attendance, attendance concerns, payslips, salary sheets,
 * leads (callbacks/sales/transfers), tasks with their attachments, and channel
 * reports. Employees keep an anonymized User row, because payroll and
 * attendance records point at it; empId stays as the only link to them.
 */

const DELETED_NAME = "Deleted User";
const DELETED_MESSAGE = "This message was deleted";
const UPLOADS_DIR = path.join(__dirname, "..", "uploads");
const CLOUDINARY_TEXT = /res\.cloudinary\.com/;

class LastSuperAdminError extends Error {
  constructor() {
    super(
      "You are the only SuperAdmin, so your account can't be deleted yet. Email digitalmitrous@gmail.com to have another SuperAdmin assigned first."
    );
    this.name = "LastSuperAdminError";
  }
}

const findAccount = async (userId) => {
  const user = await User.findOne({ _id: userId, isDeleted: { $ne: true } }).lean();
  if (user) return { type: "user", account: user };
  const admin = await Admin.findById(userId).lean();
  if (admin) return { type: "admin", account: admin };
  const client = await Client.findById(userId).lean();
  if (client) return { type: "client", account: client };
  return null;
};

// ─── Files ─────────────────────────────────────────────────────────────────

// Older messages carry the file URL in `message`, newer ones in `attachments`.
const collectCloudinaryFiles = (texts, into = new Map()) => {
  for (const text of texts) {
    if (typeof text !== "string") continue;
    for (const url of text.match(/https?:\/\/res\.cloudinary\.com\/[^\s"'<>]+/g) || []) {
      const file = parseCloudinaryUrl(url);
      if (file) into.set(file.key, file);
    }
  }
  return into;
};

const messageTexts = (doc) => [doc.message, ...(doc.attachments || [])];

const collectOwnFiles = async (id, avatar) => {
  const files = collectCloudinaryFiles([avatar]);
  const filter = {
    sender: id,
    $or: [{ message: CLOUDINARY_TEXT }, { attachments: CLOUDINARY_TEXT }],
  };
  for (const Model of [DirectMessage, ChannelMessage]) {
    const cursor = Model.find(filter).select("message attachments").lean().cursor();
    for await (const doc of cursor) collectCloudinaryFiles(messageTexts(doc), files);
  }
  return files;
};

// Uploads use the original file name as the Cloudinary id (unique_filename is
// off), so two people who both uploaded "photo.jpg" share ONE stored file.
// Drop anything another record still points at, or we'd delete their file too.
const removeFilesStillInUse = async (files) => {
  if (files.size === 0) return;
  const sources = [
    [User, { avatar: CLOUDINARY_TEXT }, "avatar", (d) => [d.avatar]],
    [Admin, { avatar: CLOUDINARY_TEXT }, "avatar", (d) => [d.avatar]],
    [Client, { avatar: CLOUDINARY_TEXT }, "avatar", (d) => [d.avatar]],
    [Channel, { image: CLOUDINARY_TEXT }, "image", (d) => [d.image]],
    ...[DirectMessage, ChannelMessage].map((Model) => [
      Model,
      { $or: [{ message: CLOUDINARY_TEXT }, { attachments: CLOUDINARY_TEXT }] },
      "message attachments",
      messageTexts,
    ]),
    [
      ChannelTask,
      {
        $or: [
          { "attachments.url": CLOUDINARY_TEXT },
          { description: CLOUDINARY_TEXT },
          { "comments.content": CLOUDINARY_TEXT },
        ],
      },
      "attachments.url description comments.content",
      (d) => [
        d.description,
        ...(d.attachments || []).map((a) => a.url),
        ...(d.comments || []).map((c) => c.content),
      ],
    ],
  ];
  for (const [Model, filter, fields, getTexts] of sources) {
    const cursor = Model.find(filter).select(fields).lean().cursor();
    for await (const doc of cursor) {
      for (const key of collectCloudinaryFiles(getTexts(doc)).keys()) files.delete(key);
    }
  }
};

const deleteLocalAvatar = async (avatar) => {
  if (typeof avatar !== "string" || !avatar.startsWith("/uploads/")) return;
  const filePath = path.resolve(UPLOADS_DIR, avatar.slice("/uploads/".length));
  if (!filePath.startsWith(UPLOADS_DIR + path.sep)) return;
  await fs.promises.rm(filePath, { force: true });
};

// The account is already gone when this runs, so failures are logged for
// manual cleanup rather than reported to the user as a failed deletion.
const deleteFiles = async (id, files, avatar) => {
  try {
    await deleteLocalAvatar(avatar);
    await removeFilesStillInUse(files);
    await deleteFromCloudinary([...files.values()]);
  } catch (err) {
    console.error(
      `accountDeletion: file cleanup failed for ${id}. Files left: ${[...files.keys()].join(", ")}`,
      err?.message || err
    );
  }
};

// ─── Database ──────────────────────────────────────────────────────────────

const eraseContent = async (id, email) => {
  const tombstone = {
    message: DELETED_MESSAGE,
    attachments: [],
    isDeleted: true,
    deletedAt: new Date(),
    deletedBy: id,
    isPinned: false,
    pinnedBy: null,
    pinnedAt: null,
  };
  // Same tombstone the normal "delete message" action leaves, so every client
  // already knows how to render it.
  await DirectMessage.updateMany({ sender: id }, { $set: tombstone });
  await ChannelMessage.updateMany({ sender: id }, { $set: { ...tombstone, mentions: [] } });

  for (const Model of [DirectMessage, ChannelMessage]) {
    // Quotes of this person's messages inside other people's replies.
    await Model.updateMany(
      { "replyPreview.sender": id },
      {
        $set: {
          "replyPreview.message": DELETED_MESSAGE,
          "replyPreview.senderName": DELETED_NAME,
        },
      }
    );
    await Model.updateMany(
      { "reactions.userId": id },
      { $pull: { reactions: { userId: id } } }
    );
  }

  await ChannelTask.updateMany(
    { "comments.author": id },
    { $pull: { comments: { author: id } } }
  );
  await Notes.deleteMany({ user_id: id });
  await Notification.deleteMany({ userId: id });
  await ChannelInvite.deleteMany({ email });
  await Channel.updateMany({ members: id }, { $pull: { members: id } });

  // The leads belong to the business; the employee's identity on them doesn't.
  for (const Model of [CallBack, Sale, Transfer]) {
    await Model.updateMany(
      { user_id: id, employeeName: { $exists: true } },
      { $set: { employeeName: DELETED_NAME } }
    );
    await Model.updateMany(
      { user_id: id, employeeEmail: { $exists: true } },
      { $unset: { employeeEmail: "" } }
    );
  }

  // Admin.allowedEmployees is deliberately NOT touched: an empty list is read
  // as "no restriction", so pulling the last id would widen that admin's access.
};

const eraseIdentity = async (type, id) => {
  if (type === "admin") return Admin.deleteOne({ _id: id });
  if (type === "client") return Client.deleteOne({ _id: id });

  // updateOne skips the pre-save hook, so hash here.
  const password = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
  return User.updateOne(
    { _id: id },
    {
      $set: {
        name: DELETED_NAME,
        email: `deleted-${id}@deleted.invalid`, // unique, and frees the real one
        phone: 0,
        password,
        avatar: "",
        jobDescription: "",
        fcmToken: "",
        isDeleted: true,
        deletedAt: new Date(),
      },
    }
  );
};

const eraseAccount = async ({ type, account }) => {
  const id = account._id;
  if (
    account.role === "superadmin" &&
    !(await Admin.exists({ role: "superadmin", _id: { $ne: id } }))
  ) {
    throw new LastSuperAdminError();
  }
  const files = await collectOwnFiles(id, account.avatar);
  // Identity goes last: if anything before it fails, the user can still sign
  // in and retry, and every step is safe to repeat.
  await eraseContent(id, account.email);
  await eraseIdentity(type, id);
  return { cleanupFiles: () => deleteFiles(id, files, account.avatar) };
};

// SuperAdmin deletions run one at a time, so two of them deleting themselves
// at the same moment can't both see the other and leave none.
let superAdminQueue = Promise.resolve();

/**
 * Erases the account and returns { cleanupFiles }, or null if there is no
 * active account with this id. Throws LastSuperAdminError.
 */
const deleteAccount = async (userId) => {
  const found = await findAccount(userId);
  if (!found) return null;
  if (found.account.role !== "superadmin") return eraseAccount(found);

  const run = superAdminQueue.then(() => eraseAccount(found));
  superAdminQueue = run.catch(() => {});
  return run;
};

module.exports = { deleteAccount, LastSuperAdminError };
