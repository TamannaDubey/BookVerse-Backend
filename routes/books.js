```js
const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

const Book = require("../models/Book");
const adminAuth = require("../middleware/adminAuth");
const supabase = require("../supabase");

const router = express.Router();

const BUCKET_NAME = "book-files";
const SIGNED_URL_EXPIRY = 60 * 60; // 1 hour

// =====================================================
// MULTER MEMORY STORAGE
// =====================================================

const storage = multer.memoryStorage();

// =====================================================
// FILE VALIDATION
// =====================================================

const fileFilter = (req, file, cb) => {
  const extension = path.extname(file.originalname).toLowerCase();

  if (
    file.fieldname === "book_file" ||
    file.fieldname === "sample_file"
  ) {
    if (
      extension !== ".pdf" ||
      file.mimetype !== "application/pdf"
    ) {
      return cb(new Error("Book and sample files must be PDF only"));
    }
  }

  if (file.fieldname === "cover_file") {
    const allowedImages = [".jpg", ".jpeg", ".png"];
    const allowedMime = ["image/jpeg", "image/png"];

    if (
      !allowedImages.includes(extension) ||
      !allowedMime.includes(file.mimetype)
    ) {
      return cb(
        new Error("Cover image must be JPG, JPEG or PNG only")
      );
    }
  }

  cb(null, true);
};

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
});

// =====================================================
// UPLOAD FILE TO SUPABASE
// =====================================================

const uploadToSupabase = async (file, folder) => {
  const extension = path.extname(file.originalname).toLowerCase();

  const fileName = `${folder}/${crypto.randomUUID()}${extension}`;

  const { data, error } = await supabase.storage
    .from(BUCKET_NAME)
    .upload(fileName, file.buffer, {
      contentType: file.mimetype,
      upsert: false,
    });

  if (error) {
    throw error;
  }

  return data.path;
};

// =====================================================
// CREATE SIGNED URL
// =====================================================

const getFileUrl = async (filePath) => {
  if (!filePath) return null;

  // Keep old URLs working for existing records.
  if (
    filePath.startsWith("http://") ||
    filePath.startsWith("https://") ||
    filePath.startsWith("/uploads/")
  ) {
    return filePath;
  }

  const { data, error } = await supabase.storage
    .from(BUCKET_NAME)
    .createSignedUrl(filePath, SIGNED_URL_EXPIRY);

  if (error) {
    throw error;
  }

  return data.signedUrl;
};

// =====================================================
// FORMAT BOOK RESPONSE
// =====================================================

const formatBook = async (book) => {
  const bookData = book.toJSON();

  bookData.cover_image = await getFileUrl(bookData.cover_image);
  bookData.sample_url = await getFileUrl(bookData.sample_url);
  bookData.full_content_url = await getFileUrl(
    bookData.full_content_url
  );

  return bookData;
};

// =====================================================
// DELETE FILES FROM SUPABASE
// =====================================================

const deleteFromSupabase = async (filePaths) => {
  const paths = filePaths.filter(
    (filePath) =>
      filePath &&
      !filePath.startsWith("http://") &&
      !filePath.startsWith("https://") &&
      !filePath.startsWith("/uploads/")
  );

  if (paths.length === 0) return;

  const { error } = await supabase.storage
    .from(BUCKET_NAME)
    .remove(paths);

  if (error) {
    throw error;
  }
};

// =====================================================
// GET ALL BOOKS
// =====================================================

router.get("/", async (req, res) => {
  try {
    const books = await Book.findAll({
      order: [["id", "DESC"]],
    });

    const formattedBooks = await Promise.all(
      books.map((book) => formatBook(book))
    );

    res.json(formattedBooks);
  } catch (err) {
    console.error("Get books error:", err);

    res.status(500).json({
      error: "Failed to fetch books",
    });
  }
});

// =====================================================
// GET SINGLE BOOK
// =====================================================

router.get("/:id", async (req, res) => {
  try {
    const book = await Book.findByPk(req.params.id);

    if (!book) {
      return res.status(404).json({
        error: "Book not found",
      });
    }

    const formattedBook = await formatBook(book);

    res.json(formattedBook);
  } catch (err) {
    console.error("Get book error:", err);

    res.status(500).json({
      error: "Failed to fetch book",
    });
  }
});

// =====================================================
// ADD BOOK
// =====================================================

router.post(
  "/",
  adminAuth,
  upload.fields([
    { name: "cover_file", maxCount: 1 },
    { name: "sample_file", maxCount: 1 },
    { name: "book_file", maxCount: 1 },
  ]),
  async (req, res) => {
    const uploadedPaths = [];

    try {
      const { title, author, price } = req.body;

      if (!title || !title.trim()) {
        return res.status(400).json({
          error: "Book title is required",
        });
      }

      if (
        price === undefined ||
        price === "" ||
        !Number.isFinite(Number(price)) ||
        Number(price) < 0
      ) {
        return res.status(400).json({
          error: "Please enter a valid price",
        });
      }

      if (!req.files?.book_file?.[0]) {
        return res.status(400).json({
          error: "Book PDF is required",
        });
      }

      if (!req.files?.cover_file?.[0]) {
        return res.status(400).json({
          error: "Cover image is required",
        });
      }

      if (!req.files?.sample_file?.[0]) {
        return res.status(400).json({
          error: "Sample PDF is required",
        });
      }

      const coverPath = await uploadToSupabase(
        req.files.cover_file[0],
        "covers"
      );
      uploadedPaths.push(coverPath);

      const samplePath = await uploadToSupabase(
        req.files.sample_file[0],
        "samples"
      );
      uploadedPaths.push(samplePath);

      const bookPath = await uploadToSupabase(
        req.files.book_file[0],
        "books"
      );
      uploadedPaths.push(bookPath);

      const book = await Book.create({
        title: title.trim(),
        author: author ? author.trim() : null,
        cover_image: coverPath,
        price: Number(price),
        sample_url: samplePath,
        full_content_url: bookPath,
      });

      res.status(201).json({
        message: "Book added successfully",
        book: await formatBook(book),
      });
    } catch (err) {
      console.error("Add book error:", err);

      // Remove uploaded files if database creation fails.
      try {
        await deleteFromSupabase(uploadedPaths);
      } catch (deleteError) {
        console.error("Upload cleanup error:", deleteError);
      }

      res.status(500).json({
        error: err.message || "Failed to add book",
      });
    }
  }
);

// =====================================================
// UPDATE BOOK
// =====================================================

router.put(
  "/:id",
  adminAuth,
  upload.fields([
    { name: "cover_file", maxCount: 1 },
    { name: "sample_file", maxCount: 1 },
    { name: "book_file", maxCount: 1 },
  ]),
  async (req, res) => {
    const uploadedPaths = [];

    try {
      const book = await Book.findByPk(req.params.id);

      if (!book) {
        return res.status(404).json({
          error: "Book not found",
        });
      }

      const { title, author, price } = req.body;

      if (!title || !title.trim()) {
        return res.status(400).json({
          error: "Title is required",
        });
      }

      if (
        price === undefined ||
        price === "" ||
        !Number.isFinite(Number(price)) ||
        Number(price) < 0
      ) {
        return res.status(400).json({
          error: "Please enter a valid price",
        });
      }

      const updateData = {
        title: title.trim(),
        author: author ? author.trim() : null,
        price: Number(price),
      };

      const oldPaths = [];

      if (req.files?.cover_file?.[0]) {
        const newPath = await uploadToSupabase(
          req.files.cover_file[0],
          "covers"
        );

        uploadedPaths.push(newPath);
        updateData.cover_image = newPath;
        oldPaths.push(book.cover_image);
      }

      if (req.files?.sample_file?.[0]) {
        const newPath = await uploadToSupabase(
          req.files.sample_file[0],
          "samples"
        );

        uploadedPaths.push(newPath);
        updateData.sample_url = newPath;
        oldPaths.push(book.sample_url);
      }

      if (req.files?.book_file?.[0]) {
        const newPath = await uploadToSupabase(
          req.files.book_file[0],
          "books"
        );

        uploadedPaths.push(newPath);
        updateData.full_content_url = newPath;
        oldPaths.push(book.full_content_url);
      }

      await book.update(updateData);

      // Delete replaced files after successful database update.
      try {
        await deleteFromSupabase(oldPaths);
      } catch (deleteError) {
        console.error("Old file cleanup error:", deleteError);
      }

      res.json({
        message: "Book updated successfully",
        book: await formatBook(book),
      });
    } catch (err) {
      console.error("Update book error:", err);

      // Clean up newly uploaded files if update fails.
      try {
        await deleteFromSupabase(uploadedPaths);
      } catch (deleteError) {
        console.error("Upload cleanup error:", deleteError);
      }

      res.status(500).json({
        error: err.message || "Failed to update book",
      });
    }
  }
);

// =====================================================
// DELETE BOOK
// =====================================================

router.delete("/:id", adminAuth, async (req, res) => {
  try {
    const book = await Book.findByPk(req.params.id);

    if (!book) {
      return res.status(404).json({
        error: "Book not found",
      });
    }

    const filesToDelete = [
      book.cover_image,
      book.sample_url,
      book.full_content_url,
    ];

    await book.destroy();

    try {
      await deleteFromSupabase(filesToDelete);
    } catch (deleteError) {
      console.error("Supabase file deletion error:", deleteError);
    }

    res.json({
      message: "Book deleted successfully",
    });
  } catch (err) {
    console.error("Delete book error:", err);

    res.status(500).json({
      error: "Failed to delete book",
    });
  }
});

// =====================================================
// MULTER ERROR HANDLER
// =====================================================

router.use((err, req, res, next) => {
  console.error("Upload error:", err);

  res.status(400).json({
    error: err.message || "File upload failed",
  });
});

module.exports = router;
```
