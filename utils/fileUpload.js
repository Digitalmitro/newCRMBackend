const cloudinary = require("cloudinary").v2;
const multer = require("multer");

require("dotenv").config();

// ✅ Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// ✅ Multer Memory Storage
const upload = multer({ storage: multer.memoryStorage() });

// ✅ Function to Upload to Cloudinary
const uploadToCloudinary = (fileBuffer, originalName, folder = "uploads") => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      { 
        folder,
        resource_type: "auto",
        use_filename: true,
        unique_filename: false,
        filename_override: originalName || "file",
        chunk_size: 6 * 1024 * 1024, // Upload in 6MB chunks
        timeout: 60000, // Increase timeout
        max_bytes: 50 * 1024 * 1024 // Increase file size limit to 50MB
      },
      (error, uploadedFile) => {
        if (error) {
          reject(error);
        } else {
          resolve(uploadedFile.secure_url);
        }
      }
    );
    uploadStream.end(fileBuffer);
  });
};

// Splits one of our own upload URLs into what Cloudinary needs to delete it.
// Returns null for anything else: message text is user-controlled, so only
// files in our cloud and in the avatar/chat folders are ever eligible.
const parseCloudinaryUrl = (url) => {
  const match = /^https?:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video|raw)\/upload\/(?:v\d+\/)?((?:avatars|chat_uploads)\/[^?#]+)/.exec(url || "");
  if (!match || match[1] !== process.env.CLOUDINARY_CLOUD_NAME) return null;
  const resourceType = match[2];
  let publicId;
  try {
    publicId = decodeURIComponent(match[3]);
  } catch (error) {
    return null;
  }
  // Only raw files keep the extension as part of their id.
  if (resourceType !== "raw") publicId = publicId.replace(/\.[^./]+$/, "");
  return { key: `${resourceType}:${publicId}`, resourceType, publicId };
};

// Takes parseCloudinaryUrl() results. The API accepts 100 ids per call.
const deleteFromCloudinary = async (files) => {
  for (const resourceType of ["image", "video", "raw"]) {
    const ids = files
      .filter((file) => file.resourceType === resourceType)
      .map((file) => file.publicId);
    for (let i = 0; i < ids.length; i += 100) {
      await cloudinary.api.delete_resources(ids.slice(i, i + 100), {
        resource_type: resourceType,
        type: "upload",
        invalidate: true, // also purge the CDN copy
      });
    }
  }
};

module.exports = { upload, uploadToCloudinary, parseCloudinaryUrl, deleteFromCloudinary };
