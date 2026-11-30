ALTER TABLE votes ADD COLUMN includes_lagoon INTEGER NOT NULL DEFAULT 0 CHECK (includes_lagoon IN (0, 1));
ALTER TABLE vote_totals ADD COLUMN review_correct INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vote_totals ADD COLUMN review_incorrect INTEGER NOT NULL DEFAULT 0;

CREATE TABLE lagoon_reports (
    dataset TEXT NOT NULL,
    detection_id INTEGER NOT NULL,
    voter TEXT NOT NULL,
    PRIMARY KEY (dataset, detection_id, voter)
) WITHOUT ROWID;

DROP TRIGGER votes_insert;
DROP TRIGGER votes_update;
DROP TRIGGER votes_delete;

CREATE TRIGGER votes_insert AFTER INSERT ON votes BEGIN
    INSERT INTO vote_totals (dataset, detection_id, correct, incorrect, review_correct, review_incorrect)
    VALUES (NEW.dataset, NEW.detection_id, NEW.correct, 1 - NEW.correct,
            NEW.includes_lagoon * NEW.correct, NEW.includes_lagoon * (1 - NEW.correct))
    ON CONFLICT (dataset, detection_id) DO UPDATE SET
        correct = correct + excluded.correct,
        incorrect = incorrect + excluded.incorrect,
        review_correct = review_correct + excluded.review_correct,
        review_incorrect = review_incorrect + excluded.review_incorrect;
END;

CREATE TRIGGER votes_update AFTER UPDATE OF correct, includes_lagoon ON votes BEGIN
    UPDATE vote_totals
    SET correct = correct + NEW.correct - OLD.correct,
        incorrect = incorrect + OLD.correct - NEW.correct,
        review_correct = review_correct + NEW.includes_lagoon * NEW.correct - OLD.includes_lagoon * OLD.correct,
        review_incorrect = review_incorrect + NEW.includes_lagoon * (1 - NEW.correct) - OLD.includes_lagoon * (1 - OLD.correct)
    WHERE dataset = NEW.dataset AND detection_id = NEW.detection_id;
END;

CREATE TRIGGER votes_delete AFTER DELETE ON votes BEGIN
    UPDATE vote_totals
    SET correct = correct - OLD.correct,
        incorrect = incorrect - (1 - OLD.correct),
        review_correct = review_correct - OLD.includes_lagoon * OLD.correct,
        review_incorrect = review_incorrect - OLD.includes_lagoon * (1 - OLD.correct)
    WHERE dataset = OLD.dataset AND detection_id = OLD.detection_id;
END;
