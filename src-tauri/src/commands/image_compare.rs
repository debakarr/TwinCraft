use image::{imageops, DynamicImage, GenericImageView, ImageBuffer, Rgba};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageCompareResult {
    pub left_width: u32,
    pub left_height: u32,
    pub right_width: u32,
    pub right_height: u32,
    pub left_data_url: String,
    pub right_data_url: String,
    pub diff_data_url: String,
    pub diff_pixel_count: u64,
    pub total_pixels: u64,
    pub diff_percent: f64,
    pub left_format: String,
    pub right_format: String,
}

#[tauri::command]
pub fn compare_images(
    left_path: String,
    right_path: String,
    tolerance: Option<u8>,
) -> Result<ImageCompareResult, String> {
    let tol = tolerance.unwrap_or(10);
    let left_img = image::open(&left_path)
        .map_err(|e| format!("Failed to open left image: {}", e))?;
    let right_img = image::open(&right_path)
        .map_err(|e| format!("Failed to open right image: {}", e))?;

    let left_fmt = format!("{:?}", left_img.color());
    let right_fmt = format!("{:?}", right_img.color());

    let (lw, lh) = left_img.dimensions();
    let (rw, rh) = right_img.dimensions();

    let max_w = lw.max(rw);
    let max_h = lh.max(rh);

    let left_rgba = left_img.to_rgba8();
    let right_rgba = right_img.to_rgba8();

    let mut left_resized = ImageBuffer::new(max_w, max_h);
    let mut right_resized = ImageBuffer::new(max_w, max_h);
    let mut diff_img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::new(max_w, max_h);

    for y in 0..max_h {
        for x in 0..max_w {
            let lp = if x < lw && y < lh {
                left_rgba.get_pixel(x, y)
            } else {
                &Rgba([0, 0, 0, 0])
            };
            let rp = if x < rw && y < rh {
                right_rgba.get_pixel(x, y)
            } else {
                &Rgba([0, 0, 0, 0])
            };
            left_resized.put_pixel(x, y, *lp);
            right_resized.put_pixel(x, y, *rp);

            let diff_pixel = if (lp[0] as i16 - rp[0] as i16).unsigned_abs() > tol as u16
                || (lp[1] as i16 - rp[1] as i16).unsigned_abs() > tol as u16
                || (lp[2] as i16 - rp[2] as i16).unsigned_abs() > tol as u16
            {
                Rgba([255, 0, 0, 255])
            } else {
                Rgba([0, 255, 0, 255])
            };
            diff_img.put_pixel(x, y, diff_pixel);
        }
    }

    let mut diff_count = 0u64;
    for y in 0..max_h {
        for x in 0..max_w {
            let dp = diff_img.get_pixel(x, y);
            if dp[0] == 255 {
                diff_count += 1;
            }
        }
    }
    let total = (max_w as u64) * (max_h as u64);
    let percent = if total > 0 {
        (diff_count as f64 / total as f64) * 100.0
    } else {
        0.0
    };

    let left_url = image_to_data_url(&DynamicImage::ImageRgba8(left_resized), "png");
    let right_url = image_to_data_url(&DynamicImage::ImageRgba8(right_resized), "png");
    let diff_url = image_to_data_url(&DynamicImage::ImageRgba8(diff_img), "png");

    Ok(ImageCompareResult {
        left_width: lw,
        left_height: lh,
        right_width: rw,
        right_height: rh,
        left_data_url: left_url,
        right_data_url: right_url,
        diff_data_url: diff_url,
        diff_pixel_count: diff_count,
        total_pixels: total,
        diff_percent: percent,
        left_format: left_fmt,
        right_format: right_fmt,
    })
}

fn image_to_data_url(img: &DynamicImage, format: &str) -> String {
    let mut buf = Vec::new();
    let fmt = match format {
        "png" => image::ImageFormat::Png,
        "jpeg" => image::ImageFormat::Jpeg,
        _ => image::ImageFormat::Png,
    };
    let _ = img.write_to(&mut std::io::Cursor::new(&mut buf), fmt);
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &buf);
    format!("data:image/png;base64,{}", b64)
}
