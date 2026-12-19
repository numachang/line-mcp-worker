-- 送った画像は、送る前に置くので、メッセージの id とは別のキー (out-<clientMessageId>) で置く。
-- NULL なら、キーはメッセージの id
ALTER TABLE messages ADD COLUMN media_key TEXT;

-- 送った画像の出どころ (URL か media:<mediaId>)。同じ clientMessageId で別の画像を送るのを断るのに使う
ALTER TABLE sends ADD COLUMN image TEXT;
