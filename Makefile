.PHONY: build clean test

build: tabautoclose-chrome.zip

tabautoclose-chrome.zip: manifest.json background.js options.html options.js icon-16.png icon-32.png icon-48.png icon-128.png
	zip -r $@ $^

test:
	node --test tests/*.test.js

clean:
	rm -f tabautoclose-chrome.zip
